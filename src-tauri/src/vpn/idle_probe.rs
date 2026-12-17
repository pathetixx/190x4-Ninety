//! A bounded batch of explicit latency checks. No VPN runtime record, proxy
//! publication, route sets, shared cache or background balancer.
use super::{SidecarSpec, SingboxState};
use crate::util::MutexExt;
use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_shell::ShellExt;
use tokio::sync::oneshot;

const MAX_NODES: usize = 24;
const MAX_BRIDGES: usize = 4;
const INVALID: &str = "invalid_probe";
const REJECTED: &str = "probe_rejected";
const FAILED: &str = "probe_failed";
const BUSY: &str = "probe_unavailable";
type Delays = HashMap<String, u64>;

#[derive(Default)]
pub(super) struct ProbeLane {
    gate: tokio::sync::Mutex<()>,
    active: Mutex<Option<(String, oneshot::Sender<()>)>>,
}

impl ProbeLane {
    pub(super) fn cancel(&self, id: Option<&str>) {
        let mut active = self.active.lock_recover();
        if active
            .as_ref()
            .is_some_and(|(key, _)| id.is_some_and(|id| id != key))
        {
            return;
        }
        if let Some((_, tx)) = active.take() {
            let _ = tx.send(());
        }
    }

    pub(super) async fn drain(&self) {
        self.cancel(None);
        // The owner drops all child handles and private configs before unlocking.
        drop(self.gate.lock().await);
    }
}

fn idle(state: &SingboxState) -> bool {
    !state.starting.load(Ordering::SeqCst)
        && !state.stopping.load(Ordering::SeqCst)
        && state.child.lock_recover().is_none()
        && state.runtime.lock_recover().is_none()
        && state.pending_cleanup.lock_recover().is_none()
        && state.xray_child.lock_recover().is_none()
        && state.sidecars.lock_recover().is_empty()
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProbeSpec {
    url: String,
    resolver: Value,
    strategy: String,
    outbounds: Vec<Value>,
    endpoints: Vec<Value>,
    xray: Option<Value>,
    sidecars: Vec<SidecarSpec>,
}

impl ProbeSpec {
    fn tags(&self) -> Result<Vec<String>, &'static str> {
        let count = self.outbounds.len() + self.endpoints.len();
        if !(1..=MAX_NODES).contains(&count) || self.sidecars.len() > MAX_BRIDGES {
            return Err(INVALID);
        }
        let url = reqwest::Url::parse(&self.url).map_err(|_| INVALID)?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(INVALID);
        }
        let mut tags = HashSet::new();
        for server in self.outbounds.iter().chain(&self.endpoints) {
            let tag = server["tag"].as_str().ok_or(INVALID)?;
            if !(tag == "proxy"
                || tag
                    .strip_prefix("node-")
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric())))
                || !tags.insert(tag.to_owned())
            {
                return Err(INVALID);
            }
        }
        Ok(tags.into_iter().collect())
    }

    fn core_config(&mut self, port: u16, secret: &str) -> Result<Value, &'static str> {
        for server in &self.outbounds {
            if !matches!(
                server["type"].as_str(),
                Some(
                    "vless"
                        | "vmess"
                        | "trojan"
                        | "shadowsocks"
                        | "hysteria2"
                        | "anytls"
                        | "mieru"
                        | "hysteria"
                        | "socks"
                        | "tuic"
                )
            ) {
                return Err(INVALID);
            }
        }
        for ep in &mut self.endpoints {
            if !matches!(ep["type"].as_str(), Some("wireguard" | "openvpn-client")) {
                return Err(INVALID);
            }
            // Both endpoint types can own an OS interface. Only userspace is allowed here.
            let fields = ep.as_object_mut().ok_or(INVALID)?;
            fields.retain(|key, _| {
                !key.eq_ignore_ascii_case("system") && !key.eq_ignore_ascii_case("listen_port")
            });
        }
        let dns = self.resolver.as_object_mut().ok_or(INVALID)?;
        dns.retain(|key, _| matches!(key.as_str(), "type" | "server" | "server_port" | "path"));
        dns.insert("tag".into(), json!("dns-direct"));
        // An endpoint-only profile still needs a default outbound.
        self.outbounds
            .push(json!({"type":"direct", "tag":"direct"}));
        Ok(json!({
            "log": {"disabled":true},
            "dns": {"servers":[self.resolver], "strategy":self.strategy, "final":"dns-direct"},
            "route": {"default_domain_resolver":{"server":"dns-direct"}, "final":"direct"},
            "outbounds": self.outbounds,
            "endpoints": self.endpoints,
            "experimental":{
                "unified_delay":{"enabled":true},
                "clash_api":{"external_controller":format!("127.0.0.1:{port}"),"secret":secret}
            }
        }))
    }
}

#[derive(Default)]
struct Engines {
    children: Vec<Child>,
    files: Vec<PathBuf>,
}

impl Drop for Engines {
    fn drop(&mut self) {
        for child in self.children.iter_mut().rev() {
            if child.kill().is_ok() {
                let _ = child.wait();
            }
        }
        for path in &self.files {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Engines {
    fn spawn(
        &mut self,
        app: &AppHandle,
        bin: &str,
        args: &[&str],
        piped: bool,
    ) -> Result<(), &'static str> {
        let mut cmd: Command = app.shell().sidecar(bin).map_err(|_| FAILED)?.into();
        let child = cmd
            .args(args)
            .stdin(if piped { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| FAILED)?;
        crate::job_guard::bind_pid(child.id());
        self.children.push(child);
        Ok(())
    }

    async fn start_json(
        &mut self,
        app: &AppHandle,
        bin: &str,
        input: &str,
        config: Value,
    ) -> Result<(), &'static str> {
        self.spawn(app, bin, &["run", "-c", input], true)?;
        let stdin = self
            .children
            .last_mut()
            .and_then(|p| p.stdin.take())
            .ok_or(FAILED)?;
        // EOF completes config loading. Keeping the child outside the writer task
        // lets cancellation unblock a full pipe even before startup finishes.
        tauri::async_runtime::spawn_blocking(move || {
            let mut writer = std::io::BufWriter::new(stdin);
            serde_json::to_writer(&mut writer, &config).map_err(|_| FAILED)?;
            writer.flush().map_err(|_| FAILED)
        })
        .await
        .map_err(|_| FAILED)?
    }

    fn start_bridge(&mut self, app: &AppHandle, spec: &SidecarSpec) -> Result<(), &'static str> {
        // Only these two clients require a file. Use the existing config directory
        // and stale-bridge cleanup convention, never a live session's filename.
        let (bin, ext, body) = bridge_config(spec)?;
        let dir = crate::app_paths::config_dir(app).map_err(|_| FAILED)?;
        std::fs::create_dir_all(&dir).map_err(|_| FAILED)?;
        let path = dir.join(format!(
            "{}-probe-{}.{ext}",
            spec.kind,
            crate::clash::new_control_secret()
        ));
        let mut file = std::fs::File::create_new(&path).map_err(|_| FAILED)?;
        self.files.push(path.clone());
        file.write_all(body.as_bytes()).map_err(|_| FAILED)?;
        drop(file);
        let path_str = path.to_str().ok_or(FAILED)?;
        let args = ["--config", path_str];
        self.spawn(
            app,
            bin,
            if spec.kind == "naive" {
                &args[1..]
            } else {
                &args
            },
            false,
        )
    }

    fn check(&mut self) -> Result<(), &'static str> {
        for child in &mut self.children {
            if child.try_wait().map_err(|_| FAILED)?.is_some() {
                // A single invalid outbound can make the whole engine exit.
                // The caller can isolate it without retrying spawn/IPC failures.
                return Err(REJECTED);
            }
        }
        Ok(())
    }
}

fn bridge_config(spec: &SidecarSpec) -> Result<(&'static str, &'static str, String), &'static str> {
    let addr = format!("127.0.0.1:{}", spec.port);
    match spec.kind.as_str() {
        "naive" => {
            let config: Value = serde_json::from_str(&spec.config).map_err(|_| INVALID)?;
            let proxy = config["proxy"].as_str().ok_or(INVALID)?;
            let body = json!({"listen":format!("socks://{addr}"),"proxy":proxy});
            Ok(("naive", "json", body.to_string()))
        }
        "trusttunnel" => {
            let config: toml::Table = spec.config.parse().map_err(|_| INVALID)?;
            let endpoint = config
                .get("endpoint")
                .and_then(toml::Value::as_table)
                .ok_or(INVALID)?;
            let body = toml::to_string(&json!({
                "loglevel":"error", "vpn_mode":"general", "killswitch_enabled":false,
                "post_quantum_group_enabled":true, "endpoint":endpoint,
                "listener":{"socks":{"address":addr}}
            }))
            .map_err(|_| INVALID)?;
            Ok(("trusttunnel_client", "toml", body))
        }
        _ => Err(INVALID),
    }
}

fn prepare_xray(mut config: Value, ports: &mut HashSet<u16>) -> Result<Value, &'static str> {
    let inbounds = config["inbounds"].as_array_mut().ok_or(INVALID)?;
    for inbound in inbounds {
        let port = inbound["port"]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .ok_or(INVALID)?;
        if !ports.remove(&port) {
            return Err(INVALID);
        }
        *inbound = json!({"tag":inbound["tag"],"listen":"127.0.0.1","port":port,
            "protocol":"socks","settings":{"auth":"noauth","udp":true}});
    }
    config.as_object_mut().ok_or(INVALID)?.retain(|key, _| {
        matches!(
            key.as_str(),
            "inbounds" | "outbounds" | "routing" | "burstObservatory" | "dns"
        )
    });
    config["log"] = json!({"loglevel":"none"});
    super::strip_xray_file_fields(&mut config);
    Ok(config)
}

async fn run_batch(
    app: &AppHandle,
    mut spec: ProbeSpec,
    timeout_ms: u32,
) -> Result<Delays, &'static str> {
    let tags = spec.tags()?;
    let mut ports: HashSet<u16> = spec
        .outbounds
        .iter()
        .filter(|o| o["type"] == "socks" && o["server"] == "127.0.0.1")
        .filter_map(|o| u16::try_from(o["server_port"].as_u64()?).ok())
        .filter(|p| *p != 0)
        .collect();
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|_| FAILED)?;
    let port = listener.local_addr().map_err(|_| FAILED)?.port();
    let secret = crate::clash::new_control_secret();
    let config = spec.core_config(port, &secret)?;
    let mut engines = Engines::default();
    let mut bridges = Vec::new();
    if let Some(xray) = spec.xray.take() {
        let xray = prepare_xray(xray, &mut ports)?;
        if let Some(p) = xray["inbounds"][0]["port"].as_u64() {
            bridges.push(p as u16);
        }
        engines.start_json(app, "xray", "stdin:", xray).await?;
    }
    for bridge in &spec.sidecars {
        if !ports.remove(&bridge.port) {
            return Err(INVALID);
        }
        engines.start_bridge(app, bridge)?;
        bridges.push(bridge.port);
    }
    drop(listener);
    engines.start_json(app, "sing-box", "stdin", config).await?;
    let client = crate::util::direct_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(450))
        .build()
        .map_err(|_| FAILED)?;
    let ready_url = format!("http://127.0.0.1:{port}/version");
    tokio::time::timeout(Duration::from_secs(5), async {
        for p in bridges {
            while tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, p))
                .await
                .is_err()
            {
                engines.check()?;
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }
        loop {
            engines.check()?;
            if client
                .get(&ready_url)
                .bearer_auth(&secret)
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
            {
                return engines.check();
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .map_err(|_| REJECTED)??;

    let probe = |tag: String| {
        let (client, secret, url) = (&client, &secret, &spec.url);
        async move {
            let delay =
                crate::clash::request_node_delay(client, port, &tag, url, timeout_ms, secret)
                    .await
                    .ok()
                    .and_then(|r| r["delay"].as_u64())
                    .filter(|&n| n < 65000)
                    .unwrap_or_default();
            (tag, delay)
        }
    };
    Ok(stream::iter(tags)
        .map(probe)
        .buffer_unordered(MAX_NODES)
        .collect()
        .await)
}

#[tauri::command]
pub async fn measure_idle_servers(
    app: AppHandle,
    state: State<'_, SingboxState>,
    id: String,
    spec: ProbeSpec,
    timeout_ms: u32,
) -> Result<Delays, &'static str> {
    let lane = &state.idle_probe;
    let _guard = lane.gate.try_lock().map_err(|_| BUSY)?;
    let (tx, rx) = oneshot::channel();
    *lane.active.lock_recover() = Some((id, tx));
    let task = async {
        if !idle(&state)
            || app
                .state::<crate::runtime_ops::RuntimeOperationCoordinator>()
                .snapshot()
                .is_some()
            || crate::killswitch::killswitch_active(app.clone())
                .await
                .map_err(|_| BUSY)?
            || !idle(&state)
        {
            return Err(BUSY);
        }
        run_batch(&app, spec, timeout_ms.clamp(500, 5000)).await
    };
    let result = tokio::select! {
        biased;
        _ = rx => Err(BUSY),
        r = tokio::time::timeout(Duration::from_secs(16), task) => r.unwrap_or(Err(FAILED)),
    };
    lane.active.lock_recover().take();
    result
}

#[tauri::command]
pub fn cancel_idle_measurement(state: State<'_, SingboxState>, id: String) {
    state.idle_probe.cancel(Some(&id));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> ProbeSpec {
        ProbeSpec {
            url: "https://probe.invalid/check".into(),
            resolver: json!({"type":"local","detour":"proxy"}),
            strategy: "prefer_ipv4".into(),
            outbounds: vec![
                json!({"type":"socks","tag":"node-a","server":"a.invalid","server_port":1080}),
            ],
            endpoints: vec![],
            xray: None,
            sidecars: vec![],
        }
    }

    #[test]
    fn batch_has_no_user_listeners_cache_automatic_probes_or_system_endpoints() {
        let mut batch = spec();
        batch.endpoints = vec![
            json!({"type":"wireguard","tag":"node-b","system":true,"listen_port":8123}),
            json!({"type":"openvpn-client","tag":"node-c","System":true}),
        ];
        assert_eq!(batch.tags().unwrap().len(), 3);
        let config = batch.core_config(38121, "test").unwrap();
        assert!(config.get("inbounds").is_none());
        assert!(config["route"].get("rules").is_none());
        assert!(config["route"].get("rule_set").is_none());
        assert!(config["experimental"].get("cache_file").is_none());
        assert_eq!(config["experimental"]["unified_delay"]["enabled"], true);
        let api = &config["experimental"]["clash_api"];
        assert_eq!(api["external_controller"], "127.0.0.1:38121");
        assert_eq!(api["secret"], "test");
        assert!(config["dns"]["servers"][0].get("detour").is_none());
        assert_eq!(config["outbounds"].as_array().unwrap().len(), 2);
        for endpoint in config["endpoints"].as_array().unwrap() {
            assert!(endpoint.get("listen_port").is_none());
            assert!(endpoint.get("system").is_none());
            assert!(endpoint.get("System").is_none());
        }
    }

    #[test]
    fn rejects_other_targets_invalid_tags_and_oversize_batches() {
        let mut batch = spec();
        batch.outbounds[0]["tag"] = json!("node-a/../../other");
        assert!(batch.tags().is_err());
        batch.outbounds = vec![json!({"tag":"proxy","type":"selector"})];
        assert!(batch.core_config(32100, "test").is_err());
        batch.outbounds = (0..=MAX_NODES)
            .map(|i| json!({"tag":format!("node-{i}")}))
            .collect();
        assert!(batch.tags().is_err());
        let mut batch = spec();
        batch.url = "file:///test".into();
        assert!(batch.tags().is_err());
    }

    #[test]
    fn bridges_are_rebuilt_with_loopback_listeners_only() {
        let config = json!({
            "inbounds":[{"port":31331,"tag":"in-0","listen":"0.0.0.0","protocol":"http"}],
            "outbounds":[{"tag":"out-0","streamSettings":{"masterKeyLog":"unused"}}],
            "api":{"listen":"0.0.0.0:1234"}
        });
        assert!(prepare_xray(config.clone(), &mut HashSet::new()).is_err());
        let xray = prepare_xray(config, &mut HashSet::from([31331])).unwrap();
        assert_eq!(xray["inbounds"][0]["listen"], "127.0.0.1");
        assert_eq!(xray["inbounds"][0]["protocol"], "socks");
        assert!(xray.get("api").is_none());
        assert!(xray["outbounds"][0]["streamSettings"]
            .get("masterKeyLog")
            .is_none());
        let bridge = SidecarSpec {
            kind: "trusttunnel".into(),
            port: 31332,
            config:
                "killswitch_enabled=true\n[endpoint]\nhostname='test.invalid'\n[listener.tun]\n"
                    .into(),
        };
        let (_, _, text) = bridge_config(&bridge).unwrap();
        let tt: toml::Table = text.parse().unwrap();
        assert_eq!(
            tt["listener"]["socks"]["address"].as_str(),
            Some("127.0.0.1:31332")
        );
        assert!(tt["listener"].get("tun").is_none());
        assert_eq!(tt["killswitch_enabled"].as_bool(), Some(false));
    }

    #[tokio::test]
    async fn stale_cancel_does_not_interrupt_a_new_batch_and_vpn_start_drains_it() {
        let state = SingboxState::default();
        assert!(idle(&state));
        let lane = &state.idle_probe;
        let gate = lane.gate.lock().await;
        let (tx, mut rx) = oneshot::channel();
        *lane.active.lock_recover() = Some(("new".into(), tx));
        lane.cancel(Some("old"));
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        state.starting.store(true, Ordering::SeqCst);
        assert!(!idle(&state));
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(lane.drain(), async {
                rx.await.unwrap();
                drop(gate);
            });
        })
        .await
        .unwrap();
        assert!(lane.gate.try_lock().is_ok());
        state.starting.store(false, Ordering::SeqCst);
        *state.pending_cleanup.lock_recover() = Some(Default::default());
        assert!(!idle(&state));
        assert_eq!(state.process_generation.load(Ordering::SeqCst), 0);
    }
}

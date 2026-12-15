// Ninety · the zapret2 engine (winws2.exe): the argument allowlist, the YouTube
// video mode and the final argv assembly.
//
// winws2 runs elevated while the strategy data passes through a directory a
// regular user can write, so every argument is re-checked here right before a
// launch. The allowlist mirrors gen_strategies.py::validate_arg: the channel
// generator filters its output with the same rules, and both sides must change
// together.
//
// Lua is code inside the elevated engine. Strategies may load only the reviewed
// scripts shipped with the app (dpi/lua) and call the reviewed desync functions
// defined there; the options that run code from an argument (luaexec,
// orchestrate, fool=, ipfrag=) are outside the allowlist.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

pub(super) const ENGINE_EXE: &str = "winws2.exe";
// The zapret1 engine of earlier Ninety versions: an orphan of it must still be
// recognised and stopped after an update.
pub(super) const LEGACY_ENGINE_EXE: &str = "winws.exe";

pub(super) const WS_OPTIONS: &str = "%YoutubeWSOptions%";
pub(super) const WS_PROFILE: &str = "%YoutubeWSProfile%";
pub(super) const WS_ACTIONS: &str = "%YoutubeWSActions%";
pub(super) const WS_DISABLED: &str = "disabled";

pub(super) const MAX_STRATEGY_ARGS: usize = 512;
pub(super) const MAX_STRATEGY_ARG_LEN: usize = 4096;

/// Scripts bundled with the app, in the order they are loaded.
pub(super) const LUA_FILES: [&str; 5] = [
    "zapret-lib.lua",
    "zapret-antidpi.lua",
    "wssize-compensate.lua",
    "wssize-retry.lua",
    "quic-upgrade.lua",
];

/// Reviewed desync functions and the bundled script that defines each one.
/// Deliberately absent: luaexec (runs Lua from an argument), orchestrate and
/// the other orchestrators (call functions by name), tls_client_hello_clone
/// (writes a variable named by an argument) and the debug helpers.
pub(super) const DESYNC_FUNCS: [(&str, &str); 29] = [
    ("drop", "zapret-antidpi.lua"),
    ("send", "zapret-antidpi.lua"),
    ("pktmod", "zapret-antidpi.lua"),
    ("pass", "zapret-lib.lua"),
    ("http_domcase", "zapret-antidpi.lua"),
    ("http_hostcase", "zapret-antidpi.lua"),
    ("http_methodeol", "zapret-antidpi.lua"),
    ("http_unixeol", "zapret-antidpi.lua"),
    ("synack_split", "zapret-antidpi.lua"),
    ("synack", "zapret-antidpi.lua"),
    ("wsize", "zapret-antidpi.lua"),
    ("wssize", "zapret-antidpi.lua"),
    ("wssize_fixer", "zapret-antidpi.lua"),
    ("syndata", "zapret-antidpi.lua"),
    ("rst", "zapret-antidpi.lua"),
    ("fake", "zapret-antidpi.lua"),
    ("multisplit", "zapret-antidpi.lua"),
    ("multidisorder", "zapret-antidpi.lua"),
    ("multidisorder_legacy", "zapret-antidpi.lua"),
    ("hostfakesplit", "zapret-antidpi.lua"),
    ("fakedsplit", "zapret-antidpi.lua"),
    ("fakeddisorder", "zapret-antidpi.lua"),
    ("tcpseg", "zapret-antidpi.lua"),
    ("oob", "zapret-antidpi.lua"),
    ("udplen", "zapret-antidpi.lua"),
    ("dht_dn", "zapret-antidpi.lua"),
    ("quic_upgrade", "quic-upgrade.lua"),
    ("wssize_first_retry", "wssize-retry.lua"),
    ("wssize_compensate", "wssize-compensate.lua"),
];

/// Reviewed desync arguments. Deliberately absent: fool and ipfrag (both name a
/// Lua function to call) and code.
pub(super) const DESYNC_KEYS: [&str; 39] = [
    "blob",
    "pattern",
    "pattern_offset",
    "seqovl",
    "seqovl_pattern",
    "pos",
    "dir",
    "payload",
    "repeats",
    "host",
    "midhost",
    "increment",
    "min",
    "max",
    "wsize",
    "scale",
    "nofake1",
    "nofake2",
    "nofake3",
    "nofake4",
    "optional",
    "nodrop",
    "disorder_after",
    "rstack",
    "urp",
    "badsum",
    "tls_mod",
    "ip_id",
    "ip_ttl",
    "ip6_ttl",
    "ip_autottl",
    "ip6_autottl",
    "tcp_seq",
    "tcp_ack",
    "tcp_ts",
    "tcp_ts_up",
    "tcp_md5",
    "tcp_flags_set",
    "tcp_flags_unset",
];

/// Desync arguments whose value names a blob (a Lua variable) or is inline hex.
pub(super) const BLOB_REF_KEYS: [&str; 3] = ["blob", "pattern", "seqovl_pattern"];

pub(super) const L7_PROTOS: [&str; 16] = [
    "all",
    "known",
    "unknown",
    "http",
    "tls",
    "xmpp",
    "mtproto",
    "bt",
    "quic",
    "wireguard",
    "dht",
    "utp_bt",
    "discord",
    "stun",
    "dns",
    "dtls",
];

pub(super) const PAYLOAD_TYPES: [&str; 27] = [
    "all",
    "known",
    "unknown",
    "empty",
    "http_req",
    "http_reply",
    "tls_client_hello",
    "tls_server_hello",
    "xmpp_stream",
    "xmpp_starttls",
    "xmpp_proceed",
    "xmpp_features",
    "mtproto_initial",
    "bt_handshake",
    "quic_initial",
    "wireguard_initiation",
    "wireguard_response",
    "wireguard_cookie",
    "wireguard_keepalive",
    "dht",
    "utp_bt_handshake",
    "discord_ip_discovery",
    "stun",
    "dns_query",
    "dns_response",
    "dtls_client_hello",
    "dtls_server_hello",
];

// Blobs winws2 defines itself; redefining one fails at startup.
const RESERVED_BLOB_PREFIX: &str = "fake_default_";

/// Global options the YouTube video mode may add before the profiles.
const WS_GLOBAL_FLAGS: [&str; 5] = [
    "--wf-tcp-empty",
    "--ipcache-hostname",
    "--ipcache-lifetime",
    "--lua-init",
    "--blob",
];

// ── Small validators (shared with the custom-strategy grammar) ───────────

pub(super) fn digits(raw: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_digit())
}

pub(super) fn bounded_int(value: &str, low: u64, high: u64) -> bool {
    digits(value, 10)
        && value
            .parse::<u64>()
            .is_ok_and(|n| (low..=high).contains(&n))
}

pub(super) fn desync_script(func: &str) -> Option<&'static str> {
    DESYNC_FUNCS
        .iter()
        .find(|(name, _)| *name == func)
        .map(|(_, script)| *script)
}

/// `[A-Za-z_][A-Za-z0-9_]{0,63}` — a Lua identifier, the form of a blob name.
pub(super) fn blob_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_alphabetic() || b == b'_')
        && value.len() <= 64
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `0x[0-9A-Fa-f]{2,4096}`.
pub(super) fn safe_hex(value: &str) -> bool {
    value.strip_prefix("0x").is_some_and(|hex| {
        (2..=4096).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

/// `%BIN%name.bin` with `[A-Za-z0-9._-]` characters only.
pub(super) fn safe_bin(value: &str) -> bool {
    value.strip_prefix("%BIN%").is_some_and(|name| {
        name.len() > ".bin".len()
            && name.ends_with(".bin")
            && !name.contains("..")
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })
}

/// `[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}`.
pub(super) fn profile_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_alphanumeric())
        && value.len() <= 64
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'.' | b'-'))
}

/// `[A-Za-z0-9_-]{1,32}`.
pub(super) fn template_name(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

// One packet position of a range: [ndbsp]\d{1,10}.
fn range_pos(value: &str) -> bool {
    match value.as_bytes().first() {
        Some(b'n' | b'd' | b'b' | b's' | b'p') => digits(&value[1..], 10),
        _ => false,
    }
}

/// `--in-range`/`--out-range`: `a`, `x`, `pos`, `pos-`, `pos-pos`, `pos<pos`,
/// `-pos`, `<pos`.
pub(super) fn valid_range(value: &str) -> bool {
    if value == "a" || value == "x" {
        return true;
    }
    if let Some(rest) = value.strip_prefix(['-', '<']) {
        return range_pos(rest);
    }
    match value.find(['-', '<']) {
        Some(at) => {
            range_pos(&value[..at]) && (at + 1 == value.len() || range_pos(&value[at + 1..]))
        }
        None => range_pos(value),
    }
}

/// `--payload`: a comma list of payload types, optionally inverted with `~`.
pub(super) fn valid_payload(value: &str) -> bool {
    value
        .strip_prefix('~')
        .unwrap_or(value)
        .split(',')
        .all(|kind| PAYLOAD_TYPES.contains(&kind))
}

pub(super) fn valid_l7(value: &str) -> bool {
    value.split(',').all(|proto| L7_PROTOS.contains(&proto))
}

// SAFE_DOMAIN from the generator: labels [A-Za-z0-9-] up to 63 characters
// without a hyphen at the edges, at least two labels, the last one 2..63 letters.
pub(super) fn safe_domain(value: &str) -> bool {
    let labels: Vec<&str> = value.split('.').collect();
    let Some((tld, rest)) = labels.split_last() else {
        return false;
    };
    !rest.is_empty()
        && (2..=63).contains(&tld.len())
        && tld.bytes().all(|b| b.is_ascii_alphabetic())
        && rest.iter().all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn valid_ports(value: &str, placeholder: &str) -> bool {
    value.split(',').all(|part| {
        if part == placeholder || part == "*" {
            return true;
        }
        let (start, end) = part.split_once('-').unwrap_or((part, part));
        let port =
            |raw: &str| -> Option<u32> { digits(raw, 5).then(|| raw.parse().ok()).flatten() };
        match (port(start), port(end)) {
            (Some(start), Some(end)) => (1..=end).contains(&start) && end <= 65535,
            _ => false,
        }
    })
}

/// Why a `--lua-desync` value is refused. `Func` — the function is not in the
/// reviewed set, `Key` — an argument is not, `Value` — a malformed value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DesyncError {
    Func,
    Key,
    Value,
}

/// `func[:key[=value]...]` with reviewed functions and arguments only.
pub(super) fn check_desync(value: &str) -> Result<(), DesyncError> {
    let (func, params) = match value.split_once(':') {
        Some((func, params)) => (func, Some(params)),
        None => (value, None),
    };
    if desync_script(func).is_none() {
        return Err(DesyncError::Func);
    }
    let Some(params) = params else {
        return Ok(());
    };
    if params.is_empty() {
        return Err(DesyncError::Value);
    }
    let parts: Vec<&str> = params.split(':').collect();
    if parts.len() > 32 {
        return Err(DesyncError::Value);
    }
    for part in parts {
        let (key, val) = match part.split_once('=') {
            Some((key, val)) => (key, Some(val)),
            None => (part, None),
        };
        let val_text = val.unwrap_or_default();
        // Keep the new cutoff options local to the function that consumes them.
        if func == "wssize_fixer" {
            let valid = match key {
                "dir" => matches!(val_text, "in" | "out" | "any"),
                "wsize" => bounded_int(val_text, 0, 65535),
                "scale" => bounded_int(val_text, 0, 14),
                "cutoff" => matches!(val_text, "a" | "x") || range_pos(val_text),
                "forced_cutoff" => val_text == "no" || valid_payload(val_text),
                _ => return Err(DesyncError::Key),
            };
            if !valid {
                return Err(DesyncError::Value);
            }
        } else if !DESYNC_KEYS.contains(&key) {
            return Err(DesyncError::Key);
        }
        if val_text.len() > 256
            || !val_text.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b',' | b'+' | b'=' | b'-')
            })
        {
            return Err(DesyncError::Value);
        }
        if let Some(val) = val {
            if BLOB_REF_KEYS.contains(&key) && !(blob_name(val) || safe_hex(val)) {
                return Err(DesyncError::Value);
            }
        }
    }
    Ok(())
}

/// Blob names referenced by a `--lua-desync` value (blob=, pattern=,
/// seqovl_pattern=), inline hex excluded.
pub(super) fn desync_blob_refs(value: &str) -> Vec<&str> {
    let Some((_, params)) = value.split_once(':') else {
        return Vec::new();
    };
    params
        .split(':')
        .filter_map(|part| part.split_once('='))
        .filter(|(key, val)| BLOB_REF_KEYS.contains(key) && blob_name(val))
        .map(|(_, val)| val)
        .collect()
}

pub(super) fn reserved_blob(name: &str) -> bool {
    name.starts_with(RESERVED_BLOB_PREFIX)
}

// --blob=name:@%BIN%file.bin | name:0xHEX
fn valid_blob(value: &str) -> bool {
    let Some((name, source)) = value.split_once(':') else {
        return false;
    };
    if !blob_name(name) || reserved_blob(name) {
        return false;
    }
    match source.strip_prefix('@') {
        Some(file) => safe_bin(file),
        None => safe_hex(source),
    }
}

/// List file flags: only the app's own names under %LISTS%. The service
/// --hostlist-auto* flags and the active node exclusion are added by the app
/// itself after validation; a strategy cannot set them.
pub(super) fn allowed_list_values(flag: &str) -> Option<&'static [&'static str]> {
    match flag {
        "--hostlist" => Some(&[
            "%LISTS%list-general.txt",
            "%LISTS%list-general-user.txt",
            "%LISTS%list-google.txt",
        ]),
        "--hostlist-exclude" => Some(&["%LISTS%list-exclude.txt", "%LISTS%list-exclude-user.txt"]),
        "--ipset" => Some(&["%LISTS%ipset-all.txt"]),
        "--ipset-exclude" => Some(&["%LISTS%ipset-exclude.txt", "%LISTS%ipset-exclude-user.txt"]),
        _ => None,
    }
}

/// Validate one strategy argument before placeholder substitution. Mirror of
/// gen_strategies.py::validate_arg: the channel generator already filters its
/// output with it, and the client repeats the check because a disk sits between
/// the signature and winws2.
pub(super) fn validate_strategy_arg(arg: &str) -> Result<(), String> {
    let reject =
        || -> Result<(), String> { Err(format!("unsafe or unknown winws2 argument: {arg:?}")) };
    if arg.len() > MAX_STRATEGY_ARG_LEN || arg.contains(['\0', '\r', '\n']) {
        return reject();
    }
    if matches!(arg, WS_OPTIONS | WS_PROFILE | WS_ACTIONS) {
        return Ok(());
    }
    let (flag, value) = match arg.split_once('=') {
        Some((flag, value)) => (flag, Some(value)),
        None => (arg, None),
    };
    let Some(value) = value else {
        // Without a value only the profile separator is allowed.
        return if flag == "--new" { Ok(()) } else { reject() };
    };
    let ok = match flag {
        "--name" => profile_name(value),
        "--template" | "--import" => template_name(value),
        "--filter-l3" => matches!(value, "ipv4" | "ipv6"),
        "--filter-tcp" | "--wf-tcp-out" => valid_ports(value, "%GameFilterTCP%"),
        "--filter-udp" | "--wf-udp-out" => valid_ports(value, "%GameFilterUDP%"),
        "--filter-l7" => valid_l7(value),
        "--payload" => valid_payload(value),
        "--in-range" | "--out-range" => valid_range(value),
        "--hostlist-domains" | "--hostlist-exclude-domains" => {
            let domains: Vec<&str> = value.split(',').collect();
            domains.len() <= 64 && domains.iter().all(|domain| safe_domain(domain))
        }
        "--lua-init" => value
            .strip_prefix("@%LUA%")
            .is_some_and(|name| LUA_FILES.contains(&name)),
        "--lua-desync" => check_desync(value).is_ok(),
        "--blob" => valid_blob(value),
        "--wf-tcp-empty" | "--ipcache-hostname" => matches!(value, "0" | "1"),
        "--ipcache-lifetime" => bounded_int(value, 0, 2_147_483_647),
        flag => allowed_list_values(flag).is_some_and(|allowed| allowed.contains(&value)),
    };
    if ok {
        Ok(())
    } else {
        reject()
    }
}

/// The whole argument list of a strategy, plus the structure the generator
/// checks: markers at most once, the profile marker only with the options one,
/// unique blob names.
pub(super) fn validate_strategy_args(args: &[String]) -> Result<(), String> {
    if args.is_empty() || args.len() > MAX_STRATEGY_ARGS {
        return Err(format!("invalid winws2 argument count: {}", args.len()));
    }
    args.iter().try_for_each(|arg| validate_strategy_arg(arg))?;
    for marker in [WS_OPTIONS, WS_PROFILE, WS_ACTIONS] {
        let count = args.iter().filter(|arg| arg.as_str() == marker).count();
        let allowed = if marker == WS_ACTIONS { 0 } else { 1 };
        if count > allowed {
            return Err(format!("{marker} appears {count} times"));
        }
    }
    if args.iter().any(|arg| arg == WS_PROFILE) && !args.iter().any(|arg| arg == WS_OPTIONS) {
        return Err(format!("{WS_PROFILE} without {WS_OPTIONS}"));
    }
    let mut names = HashSet::new();
    for arg in args {
        if let Some(name) = arg
            .strip_prefix("--blob=")
            .and_then(|value| value.split_once(':'))
            .map(|(name, _)| name)
        {
            if !names.insert(name) {
                return Err(format!("duplicate blob {name}"));
            }
        }
    }
    Ok(())
}

// ── YouTube video mode ────────────────────────────────────────────────────
// Flowseal 2.x adds a googlevideo profile that shrinks the TCP window
// (wssize) so the video servers aren't throttled. service.bat holds it as
// options + a profile + interchangeable actions; gen_strategies.py extracts
// them into youtube-ws.json. Strategies carry %YoutubeWSOptions% and
// %YoutubeWSProfile% where Flowseal substitutes them.

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct YoutubeWsMode {
    pub(super) id: String,
    #[serde(default)]
    pub(super) actions: Vec<String>,
    #[serde(default)]
    pub(super) extra: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct YoutubeWs {
    pub(super) default: String,
    pub(super) options: Vec<String>,
    pub(super) profile: Vec<String>,
    pub(super) modes: Vec<YoutubeWsMode>,
}

fn valid_mode_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn global_flag(arg: &str) -> bool {
    WS_GLOBAL_FLAGS.contains(&arg.split('=').next().unwrap_or(arg))
}

impl YoutubeWs {
    /// Parse youtube-ws.json and check it against the same rules as the
    /// generator (gen_strategies.py::parse_youtube_ws).
    pub(super) fn parse(raw: &str) -> Result<Self, String> {
        let ws: YoutubeWs =
            serde_json::from_str(raw).map_err(|e| format!("parse youtube-ws.json: {e}"))?;
        ws.validate()?;
        Ok(ws)
    }

    fn validate(&self) -> Result<(), String> {
        let bad = |what: &str| Err(format!("youtube-ws.json: {what}"));
        if self.modes.is_empty() || self.modes.len() > 8 {
            return bad("unexpected mode count");
        }
        let mut ids = HashSet::new();
        for mode in &self.modes {
            if !valid_mode_id(&mode.id) || mode.id == WS_DISABLED || !ids.insert(mode.id.as_str()) {
                return bad("invalid mode id");
            }
        }
        if self.default != WS_DISABLED && !ids.contains(self.default.as_str()) {
            return bad("unknown default mode");
        }
        let checked = |args: &[String]| -> Result<(), String> {
            if args.len() > MAX_STRATEGY_ARGS {
                return Err("youtube-ws.json: too many arguments".into());
            }
            args.iter().try_for_each(|arg| validate_strategy_arg(arg))
        };
        checked(&self.options[..])?;
        checked(&self.profile[..])?;
        if self.options.iter().any(|arg| !global_flag(arg)) {
            return bad("the options must be global options");
        }
        if self.profile.iter().filter(|arg| *arg == WS_ACTIONS).count() != 1
            || self.profile.last().map(String::as_str) != Some("--new")
            || self
                .profile
                .iter()
                .any(|arg| arg == WS_OPTIONS || arg == WS_PROFILE)
        {
            return bad("the profile must hold one action marker and end with --new");
        }
        for mode in &self.modes {
            checked(&mode.actions[..])?;
            checked(&mode.extra[..])?;
            if mode
                .actions
                .iter()
                .any(|arg| arg == "--new" || arg.starts_with('%'))
            {
                return bad("mode actions must stay inside the profile");
            }
            if mode.extra.iter().any(|arg| !global_flag(arg)) {
                return bad("mode extras must be global options");
            }
        }
        Ok(())
    }

    /// The mode to run: `None` (not chosen) → the set's default,
    /// "disabled" → no YouTube profile, an id the set doesn't know → default.
    pub(super) fn resolve(&self, requested: Option<&str>) -> Option<&YoutubeWsMode> {
        let requested = requested.map(str::trim).filter(|id| !id.is_empty());
        let id = match requested {
            Some(WS_DISABLED) => return None,
            Some(id) if self.modes.iter().any(|mode| mode.id == id) => id,
            _ => self.default.as_str(),
        };
        self.modes.iter().find(|mode| mode.id == id)
    }

    /// Every argument the mode set can add, for payload inventory checks.
    pub(super) fn all_args(&self) -> impl Iterator<Item = &String> {
        self.options.iter().chain(&self.profile).chain(
            self.modes
                .iter()
                .flat_map(|mode| mode.actions.iter().chain(&mode.extra)),
        )
    }
}

/// Replace the YouTube markers with the chosen mode, or drop them when the mode
/// is off. Empty profiles left behind (`--new --new`, a leading or trailing
/// `--new`) are collapsed.
pub(super) fn expand_youtube_ws(
    args: &[String],
    ws: &YoutubeWs,
    mode: Option<&YoutubeWsMode>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(args.len() + 24);
    for arg in args {
        match (arg.as_str(), mode) {
            (WS_OPTIONS, Some(mode)) => {
                out.extend(ws.options.iter().cloned());
                out.extend(mode.extra.iter().cloned());
            }
            (WS_PROFILE, Some(mode)) => {
                for part in &ws.profile {
                    if part == WS_ACTIONS {
                        out.extend(mode.actions.iter().cloned());
                    } else {
                        out.push(part.clone());
                    }
                }
            }
            (WS_OPTIONS | WS_PROFILE | WS_ACTIONS, _) => {}
            _ => out.push(arg.clone()),
        }
    }
    collapse_separators(out)
}

fn collapse_separators(args: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(args.len());
    for arg in args {
        if arg == "--new" && out.last().is_none_or(|last| last == "--new") {
            continue;
        }
        out.push(arg);
    }
    while out.last().is_some_and(|last| last == "--new") {
        out.pop();
    }
    out
}

// ── argv assembly ─────────────────────────────────────────────────────────

/// Strip the Windows verbatim prefix (`\\?\C:\…` → `C:\…`, `\\?\UNC\srv\…` →
/// `\\srv\…`). resource_dir()/canonicalize on Windows return such a path;
/// CreateProcess accepts it, but winws2 opens files with its own (cygwin)
/// parser, which doesn't understand `\\?\`.
pub(super) fn strip_verbatim(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = p.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        p.to_string()
    }
}

fn path_arg(dir: &Path, name: &str) -> String {
    strip_verbatim(&dir.join(name).to_string_lossy())
}

pub(super) fn game_filter_ports(game_filter: &str) -> (&'static str, &'static str) {
    match game_filter {
        "tcpudp" => ("1024-65535", "1024-65535"),
        _ => ("12", "12"), // off — a harmless single port (like Flowseal's default)
    }
}

// Autolist of blocked domains: winws2 maintains it itself in the "Blocked
// only" mode. The file name is known both to ensure_lists (creates it empty)
// and to the view/clear commands, so there is one literal for all of them.
pub(super) const AUTO_HOSTLIST_FILE: &str = "list-auto.txt";
// Detection thresholds. They match zapret's defaults (3 events in 60 s, 3
// retransmissions) but are passed explicitly: the number is shown to the user
// in a UI hint, and a silent default change in the engine must not make that
// hint wrong.
pub(super) const AUTO_FAIL_THRESHOLD: u32 = 3;
pub(super) const AUTO_RETRANS_THRESHOLD: u32 = 3;

/// What the app substitutes into a strategy at launch.
pub(super) struct ArgvContext<'a> {
    pub(super) bindata: &'a Path,
    pub(super) lists: &'a Path,
    pub(super) lua: &'a Path,
    pub(super) game_filter: &'a str,
    pub(super) ipset: &'a str,
    pub(super) youtube_ws: &'a YoutubeWs,
    pub(super) youtube_mode: Option<&'a YoutubeWsMode>,
    pub(super) auto_debug_log: Option<&'a Path>,
}

// Substitutes the batch file's placeholders with absolute paths/ports.
pub(super) fn subst(arg: &str, ctx: &ArgvContext<'_>) -> String {
    let (g_tcp, g_udp) = game_filter_ports(ctx.game_filter);
    let dir = |path: &Path| {
        format!(
            "{}{}",
            strip_verbatim(&path.to_string_lossy()),
            std::path::MAIN_SEPARATOR
        )
    };
    arg.replace("%BIN%", &dir(ctx.bindata))
        .replace("%LISTS%", &dir(ctx.lists))
        .replace("%LUA%", &dir(ctx.lua))
        .replace("%GameFilterTCP%", g_tcp)
        .replace("%GameFilterUDP%", g_udp)
        .replace("%GameFilter%", g_tcp)
}

fn flag_of(arg: &str) -> &str {
    arg.split('=').next().unwrap_or(arg)
}

/// The argument that creates a hostlist collection in a winws2 profile. It is
/// the presence of the collection (not its contents) that turns on the
/// engine's known-host requirement — see assemble_argv.
fn is_hostlist_arg(arg: &str) -> bool {
    matches!(
        flag_of(arg),
        "--hostlist"
            | "--hostlist-domains"
            | "--hostlist-exclude"
            | "--hostlist-exclude-domains"
            | "--hostlist-auto"
    )
}

struct Section {
    args: Vec<String>,
    template: Option<String>,
}

impl Section {
    fn has(&self, arg: &str) -> bool {
        self.args.iter().any(|a| a == arg)
    }

    fn imports(&self) -> impl Iterator<Item = &str> {
        self.args.iter().filter_map(|a| a.strip_prefix("--import="))
    }
}

fn split_sections(args: Vec<String>) -> Vec<Section> {
    let mut sections = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let finish = |current: &mut Vec<String>, sections: &mut Vec<Section>| {
        let args = std::mem::take(current);
        let template = args
            .iter()
            .find_map(|a| a.strip_prefix("--template="))
            .map(str::to_string);
        sections.push(Section { args, template });
    };
    for arg in args {
        if arg == "--new" {
            finish(&mut current, &mut sections);
        } else {
            current.push(arg);
        }
    }
    finish(&mut current, &mut sections);
    sections
}

/// Whether a template, directly or through its own imports, brings a hostlist
/// collection into the profile that imports it.
fn template_has_hostlist(
    name: &str,
    templates: &HashMap<String, usize>,
    sections: &[Section],
    seen: &mut HashSet<String>,
) -> bool {
    if !seen.insert(name.to_string()) {
        return false;
    }
    let Some(&index) = templates.get(name) else {
        return false;
    };
    let section = &sections[index];
    section.args.iter().any(|a| is_hostlist_arg(a))
        || section
            .imports()
            .any(|inner| template_has_hostlist(inner, templates, sections, seen))
}

/// The winws2 argv for a strategy after every substitution the app owns: the
/// YouTube video mode, paths, the game ipset, the autolist gate and the VPN
/// endpoint exclusion. The real launch, the auto-tuning and the custom-strategy
/// dry run share it, so the engine checks exactly what would start.
///
/// Profiles and templates. `--template=X` turns a section into a template that
/// is never matched itself; `--import=X` copies its filters into a profile.
/// The app's own additions go only into real profiles: a list file registered
/// twice in one profile is an engine error, and import copies template lists
/// without that check.
///
/// The game filter must not depend on the IPset switch. The Game Filter
/// profiles are gated by the shared `ipset-all.txt`, whose contents follow the
/// IPset mode: in "off" it holds a known-nonexistent 203.0.113.113/32, and in
/// "loaded" a list of blocked IPs without game servers — either way the game
/// filter would match nothing. Game profiles get their own always empty
/// ipset-game.txt instead: an empty ipset collection means "don't filter by IP".
///
/// "Blocked only" re-gates the profiles that the empty ipset opens in "All
/// sites" onto the winws2 autolist: a domain outside every list goes without
/// the bypass until the engine sees it fail (retransmissions, an early RST, a
/// DPI redirect) — see the autohostlist failure detector in the zapret2 manual.
/// winws2 intercepts outgoing UDP only, so the QUIC detector would never see a
/// server answer and would record every QUIC host as blocked: in UDP profiles it
/// is switched off (`--hostlist-auto-udp-out=0`) and QUIC uses the hosts the TCP
/// detector found. Game profiles have no host and are left alone.
///
/// The active VPN endpoint is excluded in every profile: `--ipset-exclude`
/// always (the ipset check doesn't look at the host), `--hostlist-exclude` only
/// where the profile already has a hostlist collection. In zapret a profile
/// with a non-empty hostlist collection doesn't match at all without a known
/// host, so the domain exclusion in Discord voice or game profiles would switch
/// their desync off. Both files always stay in argv, even when empty: winws2
/// rereads them by mtime, and a node switch applies without a restart.
pub(super) fn assemble_argv(strategy_args: &[String], ctx: &ArgvContext<'_>) -> Vec<String> {
    let (g_tcp, g_udp) = game_filter_ports(ctx.game_filter);
    let expanded = expand_youtube_ws(strategy_args, ctx.youtube_ws, ctx.youtube_mode);
    let args: Vec<String> = expanded.iter().map(|a| subst(a, ctx)).collect();
    let mut sections = split_sections(args);

    let templates: HashMap<String, usize> = sections
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.template.clone().map(|name| (name, i)))
        .collect();
    let gated = format!("--ipset={}", path_arg(ctx.lists, "ipset-all.txt"));
    let game_ipset = format!("--ipset={}", path_arg(ctx.lists, "ipset-game.txt"));
    let auto_list = format!(
        "--hostlist-auto={}",
        path_arg(ctx.lists, AUTO_HOSTLIST_FILE)
    );
    let game_markers = [
        format!("--filter-tcp={g_tcp}"),
        format!("--filter-udp={g_udp}"),
    ];
    let vpn_domain = format!(
        "--hostlist-exclude={}",
        path_arg(ctx.lists, "active-vpn-domain.txt")
    );
    let vpn_ip = format!(
        "--ipset-exclude={}",
        path_arg(ctx.lists, "active-vpn-ip.txt")
    );

    // Hostlist awareness is decided on the strategy's own filters, before the
    // autolist is added.
    let hostname_aware: Vec<bool> = sections
        .iter()
        .map(|section| {
            section.args.iter().any(|a| is_hostlist_arg(a))
                || section.imports().any(|name| {
                    template_has_hostlist(name, &templates, &sections, &mut HashSet::new())
                })
        })
        .collect();

    let mut auto_used = false;
    for (index, section) in sections.iter_mut().enumerate() {
        if section.template.is_some() {
            continue;
        }
        let is_game = game_markers.iter().any(|marker| section.has(marker));
        let udp = section.args.iter().any(|a| flag_of(a) == "--filter-udp");
        let mut out = Vec::with_capacity(section.args.len() + 6);
        for arg in section.args.drain(..) {
            if arg != gated {
                out.push(arg);
            } else if is_game && ctx.game_filter == "tcpudp" {
                out.push(game_ipset.clone());
            } else if !is_game && ctx.ipset == "auto" {
                auto_used = true;
                out.push(auto_list.clone());
                out.push(format!(
                    "--hostlist-auto-fail-threshold={AUTO_FAIL_THRESHOLD}"
                ));
                out.push(format!(
                    "--hostlist-auto-retrans-threshold={AUTO_RETRANS_THRESHOLD}"
                ));
                if udp {
                    out.push("--hostlist-auto-udp-out=0".to_string());
                }
            } else {
                out.push(arg);
            }
        }
        if hostname_aware[index] || out.contains(&auto_list) {
            out.push(vpn_domain.clone());
        }
        out.push(vpn_ip.clone());
        section.args = out;
    }

    let mut argv: Vec<String> = Vec::new();
    if auto_used {
        if let Some(log) = ctx.auto_debug_log {
            argv.push(format!(
                "--hostlist-auto-debug={}",
                strip_verbatim(&log.to_string_lossy())
            ));
        }
    }
    for (index, section) in sections.into_iter().enumerate() {
        if index > 0 {
            argv.push("--new".to_string());
        }
        argv.extend(section.args);
    }
    dedupe_globals(argv)
}

// A strategy and the YouTube mode may both name the same script or blob; an
// identical repeat is dropped (a second load of a script would run it twice).
fn dedupe_globals(argv: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    argv.into_iter()
        .filter(|arg| {
            !(arg.starts_with("--blob=") || arg.starts_with("--lua-init="))
                || seen.insert(arg.clone())
        })
        .collect()
}

/// Payload files the arguments name through `%BIN%` (`--blob=x:@%BIN%f.bin`).
pub(super) fn referenced_bins<'a>(
    args: impl IntoIterator<Item = &'a String>,
) -> std::collections::BTreeSet<String> {
    let mut need = std::collections::BTreeSet::new();
    for arg in args {
        if let Some(at) = arg.find("%BIN%") {
            let name: String = arg[at + "%BIN%".len()..]
                .chars()
                .take_while(|c| !c.is_whitespace())
                .collect();
            if name.ends_with(".bin") {
                need.insert(name);
            }
        }
    }
    need
}

/// The blobs.lua table of the active set: blob name → payload file. A pasted
/// Flowseal line that loads blobs.lua is translated into explicit --blob
/// arguments with it. Entries that don't pass the blob/file rules are dropped.
pub(super) fn parse_blob_table(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let table: BTreeMap<String, String> =
        serde_json::from_str(raw).map_err(|e| format!("parse blobs.json: {e}"))?;
    if table.len() > 256 {
        return Err("blobs.json: too many entries".into());
    }
    Ok(table
        .into_iter()
        .filter(|(name, file)| {
            blob_name(name) && !reserved_blob(name) && safe_bin(&format!("%BIN%{file}"))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::MAIN_SEPARATOR;

    const BUNDLED_WS: &str = include_str!("../../dpi/youtube-ws.json");
    const LUA_SOURCES: [(&str, &str); 5] = [
        (
            "zapret-lib.lua",
            include_str!("../../dpi/lua/zapret-lib.lua"),
        ),
        (
            "zapret-antidpi.lua",
            include_str!("../../dpi/lua/zapret-antidpi.lua"),
        ),
        (
            "wssize-compensate.lua",
            include_str!("../../dpi/lua/wssize-compensate.lua"),
        ),
        (
            "wssize-retry.lua",
            include_str!("../../dpi/lua/wssize-retry.lua"),
        ),
        (
            "quic-upgrade.lua",
            include_str!("../../dpi/lua/quic-upgrade.lua"),
        ),
    ];

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    fn ws() -> YoutubeWs {
        YoutubeWs::parse(BUNDLED_WS).unwrap()
    }

    fn list(name: &str) -> String {
        Path::new("L").join(name).to_string_lossy().into_owned()
    }

    fn argv(
        args: &[&str],
        game_filter: &str,
        ipset: &str,
        mode: Option<&str>,
        debug: Option<&Path>,
    ) -> Vec<String> {
        let ws = ws();
        let ctx = ArgvContext {
            bindata: Path::new("B"),
            lists: Path::new("L"),
            lua: Path::new("U"),
            game_filter,
            ipset,
            youtube_ws: &ws,
            youtube_mode: ws.resolve(mode),
            auto_debug_log: debug,
        };
        assemble_argv(&strings(args), &ctx)
    }

    fn sections(argv: &[String]) -> Vec<Vec<String>> {
        argv.split(|arg| arg == "--new")
            .map(|section| section.to_vec())
            .collect()
    }

    fn vpn_domain() -> String {
        format!("--hostlist-exclude={}", list("active-vpn-domain.txt"))
    }

    fn vpn_ip() -> String {
        format!("--ipset-exclude={}", list("active-vpn-ip.txt"))
    }

    #[test]
    fn strip_verbatim_forms() {
        assert_eq!(
            strip_verbatim(r"\\?\C:\dir\winws2.exe"),
            r"C:\dir\winws2.exe"
        );
        assert_eq!(strip_verbatim(r"\\?\UNC\srv\share\x"), r"\\srv\share\x");
        assert_eq!(strip_verbatim(r"C:\plain\path"), r"C:\plain\path");
        assert_eq!(strip_verbatim("/unix/style"), "/unix/style");
    }

    #[test]
    fn subst_replaces_placeholders() {
        let ws = ws();
        let ctx = ArgvContext {
            bindata: Path::new("BIN"),
            lists: Path::new("LST"),
            lua: Path::new("LUA"),
            game_filter: "tcpudp",
            ipset: "any",
            youtube_ws: &ws,
            youtube_mode: None,
            auto_debug_log: None,
        };
        let sep = MAIN_SEPARATOR;
        assert_eq!(
            subst("--blob=x:@%BIN%tls.bin", &ctx),
            format!("--blob=x:@BIN{sep}tls.bin")
        );
        assert_eq!(
            subst("--hostlist=%LISTS%list-general.txt", &ctx),
            format!("--hostlist=LST{sep}list-general.txt")
        );
        assert_eq!(
            subst("--lua-init=@%LUA%zapret-lib.lua", &ctx),
            format!("--lua-init=@LUA{sep}zapret-lib.lua")
        );
        assert_eq!(
            subst("--wf-tcp-out=80,%GameFilterTCP%", &ctx),
            "--wf-tcp-out=80,1024-65535"
        );
        assert_eq!(subst("%GameFilter%", &ctx), "1024-65535");
        let off = ArgvContext {
            game_filter: "off",
            ..ctx
        };
        assert_eq!(
            subst("--filter-udp=%GameFilterUDP%", &off),
            "--filter-udp=12"
        );
    }

    #[test]
    fn hostlist_arg_detection_ignores_auto_tuning_flags() {
        assert!(is_hostlist_arg("--hostlist=x"));
        assert!(is_hostlist_arg("--hostlist-exclude=x"));
        assert!(is_hostlist_arg("--hostlist-domains=a,b"));
        assert!(is_hostlist_arg("--hostlist-exclude-domains=a,b"));
        assert!(is_hostlist_arg("--hostlist-auto=x"));
        assert!(!is_hostlist_arg("--hostlist-auto-fail-threshold=3"));
        assert!(!is_hostlist_arg("--hostlist-auto-udp-out=0"));
        assert!(!is_hostlist_arg("--filter-l7=discord,stun"));
    }

    // Regression from zapret1: the active node exclusion appended to the end of
    // the line covered only the last profile, and the engine desynced traffic to
    // our own server through another one. Templates are never matched and get
    // nothing; a hostlist exclusion goes only where the profile (or a template
    // it imports) already has a hostlist collection — elsewhere it would switch
    // the profile off for traffic without a known host.
    #[test]
    fn vpn_exclusion_lands_in_every_profile() {
        let out = argv(
            &[
                "--template=h",
                "--hostlist-exclude=%LISTS%list-exclude.txt",
                "--new",
                "--filter-udp=443",
                "--hostlist=%LISTS%list-general.txt",
                "--lua-desync=fake:blob=quic_google",
                "--new",
                "--filter-udp=50000-50100",
                "--filter-l7=discord,stun",
                "--lua-desync=fake:blob=x",
                "--new",
                "--filter-tcp=443",
                "--import=h",
                "--lua-desync=multisplit",
            ],
            "off",
            "any",
            Some(WS_DISABLED),
            None,
        );
        let s = sections(&out);
        assert_eq!(s.len(), 4);
        assert_eq!(
            s[0],
            vec![
                "--template=h".to_string(),
                format!("--hostlist-exclude={}", list("list-exclude.txt")),
            ]
        );
        assert_eq!(s[1][s[1].len() - 2..], [vpn_domain(), vpn_ip()]);
        assert_eq!(s[2].last(), Some(&vpn_ip()));
        assert!(!s[2].contains(&vpn_domain()));
        assert_eq!(s[3][s[3].len() - 2..], [vpn_domain(), vpn_ip()]);
    }

    // The game filter must work in any IPset mode: Game Filter profiles go to
    // their own empty ipset-game.txt, the rest stay on ipset-all.txt.
    #[test]
    fn game_profiles_get_their_own_ipset() {
        let args = [
            "--filter-tcp=80,443",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=multisplit",
            "--new",
            "--filter-tcp=%GameFilterTCP%",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=multisplit",
            "--new",
            "--filter-udp=%GameFilterUDP%",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=fake:blob=x",
        ];
        let all = format!("--ipset={}", list("ipset-all.txt"));
        let game = format!("--ipset={}", list("ipset-game.txt"));
        let s = sections(&argv(&args, "tcpudp", "loaded", Some(WS_DISABLED), None));
        assert!(s[0].contains(&all));
        assert_eq!(
            s[1][..3],
            strings(&["--filter-tcp=1024-65535", &game, "--lua-desync=multisplit"])[..]
        );
        assert_eq!(s[2][1], game);
        // Game filter off: the placeholder port and the shared gate stay.
        let s = sections(&argv(&args, "off", "loaded", Some(WS_DISABLED), None));
        assert_eq!(s[1][..2], strings(&["--filter-tcp=12", &all])[..]);
    }

    // "Blocked only": the IP gate of a non-game profile becomes the autolist with
    // explicit thresholds; the QUIC detector is off in UDP profiles; game
    // profiles keep their gate; the autolist gets the VPN domain exclusion.
    #[test]
    fn auto_mode_swaps_the_ip_gate_for_the_autolist() {
        let args = [
            "--filter-tcp=80,443",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=multisplit",
            "--new",
            "--filter-udp=443",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=fake:blob=x",
            "--new",
            "--filter-tcp=%GameFilterTCP%",
            "--ipset=%LISTS%ipset-all.txt",
            "--lua-desync=multisplit",
        ];
        let log = Path::new("D").join("auto.log");
        let auto = format!("--hostlist-auto={}", list(AUTO_HOSTLIST_FILE));
        let out = argv(&args, "off", "auto", Some(WS_DISABLED), Some(&log));
        assert_eq!(
            out[0],
            format!("--hostlist-auto-debug={}", log.to_string_lossy())
        );
        let s = sections(&out[1..]);
        assert_eq!(
            s[0],
            vec![
                "--filter-tcp=80,443".to_string(),
                auto.clone(),
                "--hostlist-auto-fail-threshold=3".to_string(),
                "--hostlist-auto-retrans-threshold=3".to_string(),
                "--lua-desync=multisplit".to_string(),
                vpn_domain(),
                vpn_ip(),
            ]
        );
        assert!(s[1].contains(&auto));
        assert!(s[1].contains(&"--hostlist-auto-udp-out=0".to_string()));
        assert!(!s[2].contains(&auto));
        assert!(s[2].contains(&format!("--ipset={}", list("ipset-all.txt"))));
        // Other modes leave the gate and add no debug log.
        let out = argv(&args, "off", "any", Some(WS_DISABLED), Some(&log));
        assert!(!out.iter().any(|arg| arg.starts_with("--hostlist-auto")));
    }

    #[test]
    fn youtube_mode_expands_or_drops_its_markers() {
        let args = [
            "--wf-tcp-out=443",
            WS_OPTIONS,
            "--blob=x:0x00",
            "--lua-init=@%LUA%zapret-lib.lua",
            "--lua-init=@%LUA%wssize-retry.lua",
            "--template=i",
            "--new",
            WS_PROFILE,
            "--filter-tcp=443",
            "--lua-desync=multisplit",
        ];
        let disorder = "--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero";
        for mode in [None, Some("bogus"), Some("ws-disorder")] {
            let out = argv(&args, "off", "any", mode, None);
            assert!(out.iter().all(|arg| !arg.starts_with('%')), "{out:?}");
            assert!(out.contains(&disorder.to_string()), "{mode:?}");
            let s = sections(&out);
            assert_eq!(s.len(), 3);
            assert_eq!(s[1][0], "--name=GooglevideoWS");
            assert!(s[1].contains(&vpn_domain()));
            assert_eq!(s[2][0], "--filter-tcp=443");
            // The strategy and the mode load wssize-retry.lua once.
            let retry = format!("--lua-init=@U{MAIN_SEPARATOR}wssize-retry.lua");
            assert_eq!(out.iter().filter(|arg| **arg == retry).count(), 1);
        }
        let out = argv(&args, "off", "any", Some("ws-fake"), None);
        assert!(out.contains(&"--blob=gz:0x00000000".to_string()));
        let out = argv(&args, "off", "any", Some(WS_DISABLED), None);
        assert!(!out.iter().any(|arg| arg.contains("GooglevideoWS")));
        assert!(!out.iter().any(|arg| arg.starts_with('%')));
        assert!(!out
            .windows(2)
            .any(|pair| pair[0] == "--new" && pair[1] == "--new"));
        assert_eq!(sections(&out).len(), 2);
    }

    #[test]
    fn bundled_youtube_modes_resolve() {
        let ws = ws();
        assert_eq!(
            ws.resolve(None).map(|m| m.id.as_str()),
            Some(ws.default.as_str())
        );
        assert_eq!(
            ws.resolve(Some("bogus")).map(|m| m.id.as_str()),
            Some(ws.default.as_str())
        );
        assert!(ws.resolve(Some(WS_DISABLED)).is_none());
        assert_eq!(
            ws.resolve(Some("ws-fake")).map(|m| m.id.as_str()),
            Some("ws-fake")
        );
        // A mode set that tries to smuggle a profile option into the globals.
        let forged = BUNDLED_WS.replace("\"--wf-tcp-empty=1\"", "\"--filter-tcp=443\"");
        assert!(YoutubeWs::parse(&forged).is_err());
        let forged = BUNDLED_WS.replace("\"%YoutubeWSActions%\",", "");
        assert!(YoutubeWs::parse(&forged).is_err());
    }

    // Every reviewed desync function is defined in the script it is attributed
    // to: a strategy loads exactly that script for it.
    #[test]
    fn desync_functions_live_in_their_scripts() {
        let names: Vec<&str> = LUA_SOURCES.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, LUA_FILES);
        for (func, script) in DESYNC_FUNCS {
            let (_, source) = LUA_SOURCES
                .iter()
                .find(|(name, _)| *name == script)
                .unwrap();
            let definition = format!("function {func}(");
            assert!(
                source.starts_with(&definition) || source.contains(&format!("\n{definition}")),
                "{func} is not defined in {script}"
            );
        }
        for forbidden in ["luaexec", "orchestrate", "tls_client_hello_clone"] {
            assert!(desync_script(forbidden).is_none(), "{forbidden}");
        }
    }

    #[test]
    fn allowlist_keeps_the_strategy_grammar() {
        for arg in [
            "--new",
            WS_OPTIONS,
            WS_PROFILE,
            "--filter-tcp=%GameFilterTCP%",
            "--filter-udp=19294-19344,50000-50100",
            "--wf-udp-out=443,19294-19344,50000-50100,%GameFilterUDP%",
            "--name=Domain Quic",
            "--template=i",
            "--import=h",
            "--filter-l7=discord,stun,unknown",
            "--payload=tls_client_hello,http_req",
            "--out-range=-n3",
            "--in-range=x",
            "--out-range=a",
            "--lua-init=@%LUA%zapret-antidpi.lua",
            "--lua-desync=wssize_fixer:dir=out:wsize=1:scale=1:cutoff=n3:forced_cutoff=no",
            "--lua-desync=wssize_fixer:forced_cutoff=tls_client_hello,http_req",
            "--lua-desync=fake:blob=quic_google:repeats=6",
            "--lua-desync=fake:blob=tls_sferum:tls_mod=rnd,dupsid,sni=www.google.com:tcp_ts=-600000:repeats=4",
            "--lua-desync=multisplit:pos=2,sld+2,midsld+2,endhost-3:seqovl=717:seqovl_pattern=tls_google2:ip_id=zero",
            "--blob=tls_google:@%BIN%tls_clienthello_www_google_com.bin",
            "--blob=zero4:0x00000000",
            "--hostlist=%LISTS%list-general.txt",
            "--ipset-exclude=%LISTS%ipset-exclude-user.txt",
            "--hostlist-domains=discord.media,dis.gd",
            "--wf-tcp-empty=1",
            "--ipcache-lifetime=86400",
        ] {
            assert!(validate_strategy_arg(arg).is_ok(), "{arg}");
        }
    }

    #[test]
    fn allowlist_rejects_forged_arguments() {
        for arg in [
            r"--debug=@C:\x",
            "--debug",
            r"--pidfile=C:\x",
            r"--hostlist=..\..\x",
            r"--hostlist=C:\x",
            "--hostlist=%LISTS%list-auto.txt",
            "--hostlist-auto=%LISTS%list-auto.txt",
            "--hostlist-auto-udp-out=0",
            "--lua-init=@%LUA%blobs.lua",
            r"--lua-init=@C:\x.lua",
            "--lua-init=os.execute('x')",
            "--lua-desync=luaexec:code=os.execute",
            "--lua-desync=orchestrate",
            "--lua-desync=pos_parse",
            "--lua-desync=wssize_fixer:fool=load",
            "--lua-desync=wssize_fixer:cutoff=n1-n2",
            "--lua-desync=wssize_fixer:forced_cutoff=bogus",
            "--lua-desync=wssize_fixer:scale=15",
            "--lua-desync=wssize_fixer:wsize=65536",
            "--lua-desync=wssize_fixer:dir",
            "--lua-desync=fake:cutoff=n3",
            "--lua-desync=fake:fool=x",
            "--lua-desync=fake:ipfrag=x",
            "--lua-desync=fake:blob=a b",
            r"--lua-desync=fake:blob=..\x",
            "--blob=fake_default_tls:0x00",
            r"--blob=x:@C:\x.bin",
            r"--blob=x:@%BIN%..\x.bin",
            "--blob=x:@%BIN%x.txt",
            "--blob=1x:0x00",
            "--ipset=%LISTS%ipset-all.txt\n--debug",
            "--new=1",
            "--filter-tcp=0",
            "--filter-tcp=80-70",
            "--wf-tcp-out=%GameFilterUDP%",
            "--hostlist-domains=a.com,../b",
            "--wf-tcp-empty=2",
            "",
        ] {
            assert!(validate_strategy_arg(arg).is_err(), "{arg:?}");
        }
        assert!(validate_strategy_arg(&format!("--blob=x:0x{}", "0".repeat(5000))).is_err());
    }

    #[test]
    fn strategy_structure_is_checked() {
        let ok = strings(&[WS_OPTIONS, "--filter-tcp=443", "--new", WS_PROFILE, "--new"]);
        assert!(validate_strategy_args(&ok).is_ok());
        for args in [
            vec![WS_PROFILE, "--filter-tcp=443"],
            vec![WS_OPTIONS, WS_OPTIONS, "--filter-tcp=443"],
            vec![WS_OPTIONS, WS_ACTIONS],
            vec!["--blob=a:0x00", "--blob=a:0x01"],
            vec![],
        ] {
            assert!(validate_strategy_args(&strings(&args)).is_err(), "{args:?}");
        }
    }

    #[test]
    fn desync_values_are_classified() {
        assert_eq!(check_desync("fake:blob=x:repeats=6"), Ok(()));
        assert_eq!(check_desync("pass"), Ok(()));
        assert_eq!(check_desync("nonsense"), Err(DesyncError::Func));
        assert_eq!(check_desync("fake:bogus=1"), Err(DesyncError::Key));
        assert_eq!(check_desync("fake:"), Err(DesyncError::Value));
        assert_eq!(check_desync("fake:blob=a;b"), Err(DesyncError::Value));
        assert_eq!(
            desync_blob_refs("multisplit:pos=1:seqovl=681:seqovl_pattern=tls_google:blob=0x00"),
            vec!["tls_google"]
        );
    }

    #[test]
    fn ranges_validate() {
        for ok in ["a", "x", "n3", "-n3", "<s1", "d2-", "n1-n4", "s1<d100"] {
            assert!(valid_range(ok), "{ok}");
        }
        for bad in ["", "x2", "n", "-", "q1", "n1-q2"] {
            assert!(!valid_range(bad), "{bad}");
        }
    }

    #[test]
    fn blob_table_drops_unsafe_entries() {
        let table = parse_blob_table(
            r#"{"ok":"a.bin","fake_default_tls":"b.bin","bad":"../c.bin","1x":"d.bin","txt":"e.txt"}"#,
        )
        .unwrap();
        assert_eq!(table.len(), 1);
        assert_eq!(table.get("ok").map(String::as_str), Some("a.bin"));
        let bundled = parse_blob_table(include_str!("../../dpi/blobs.json")).unwrap();
        assert!(bundled.contains_key("quic_google"));
    }

    #[test]
    fn referenced_bins_reads_blob_files() {
        let args = strings(&[
            "--blob=a:@%BIN%one.bin",
            "--blob=b:0x00",
            "%LISTS%list-general.txt",
            "%BIN%",
        ]);
        let need = referenced_bins(&args);
        assert_eq!(need.into_iter().collect::<Vec<_>>(), vec!["one.bin"]);
    }
}

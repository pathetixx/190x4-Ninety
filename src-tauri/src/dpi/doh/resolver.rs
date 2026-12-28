use crate::{dnscheck, util, util::MutexExt};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MEDIA: &str = "application/dns-message";
const FAILED: &str = "dpi.doh.failed";
const DNS: &str = "dpi.doh.dns";
const TLS: &str = "dpi.doh.tls";
const LIMIT: usize = 6;
const TIMEOUT: Duration = Duration::from_secs(3);

pub(crate) type Probe = Result<u64, &'static str>;

struct Resolver {
    client: reqwest::Client,
    url: reqwest::Url,
}

fn request_error(error: &reqwest::Error) -> &'static str {
    use std::error::Error;
    let mut cause = error.source();
    while let Some(err) = cause {
        if err.is::<rustls::Error>()
            || err
                .downcast_ref::<std::io::Error>()
                .and_then(|io| io.get_ref())
                .is_some_and(|inner| inner.is::<rustls::Error>())
        {
            return TLS;
        }
        cause = err.source();
    }
    FAILED
}

fn endpoint(raw: &str) -> Option<reqwest::Url> {
    if raw.len() > 1024
        || raw.contains(['@', '\\', ',', '#'])
        || raw.chars().any(char::is_whitespace)
    {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']);
    if url.scheme() != "https" || url.port() == Some(0) || url.query().is_some() {
        return None;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if dnscheck::is_impossible_resolver_ip(ip) {
            return None;
        }
    } else if !host.contains('.')
        || host.len() > 253
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return None;
    }
    Some(url)
}

impl Resolver {
    async fn prepare(url: reqwest::Url) -> Result<Self, &'static str> {
        let host = url.host_str().ok_or(DNS)?.trim_matches(['[', ']']);
        let mut builder = util::direct_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TIMEOUT);
        // Resolve once before capture. Keep the hostname in the URL for SNI
        // and certificate validation, including on every reconnect.
        if host.parse::<IpAddr>().is_err() {
            let addresses: Vec<_> = tokio::net::lookup_host((host, url.port().unwrap_or(443)))
                .await
                .map_err(|_| DNS)?
                .filter(|addr| !dnscheck::is_impossible_resolver_ip(addr.ip()))
                .take(16)
                .collect();
            if addresses.is_empty() {
                return Err(DNS);
            }
            builder = builder.resolve_to_addrs(host, &addresses);
        }
        let client = builder.build().map_err(|_| FAILED)?;
        let resolver = Self { client, url };
        let query = dnscheck::build_dns_query("example.com").map_err(|_| DNS)?;
        let answer = resolver.exchange(&query).await?;
        dnscheck::validate_dns_response(&answer, &query).map_err(|_| DNS)?;
        Ok(resolver)
    }

    async fn exchange(&self, query: &[u8]) -> Result<Vec<u8>, &'static str> {
        // RFC 8484 section 4.1. HTTP correlates replies. Keep the UDP ID local.
        let mut wire = query.to_vec();
        wire[..2].fill(0);
        let response = self
            .client
            .post(self.url.clone())
            .header("Accept", MEDIA)
            .header("Content-Type", MEDIA)
            .body(wire.clone())
            .send()
            .await
            .map_err(|e| request_error(&e))?;
        if !response.status().is_success()
            || !response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                .is_some_and(|v| v.trim().eq_ignore_ascii_case(MEDIA))
        {
            return Err(FAILED);
        }
        let mut bytes = util::read_response_capped(response, 65535, "DoH")
            .await
            .map_err(|_| FAILED)?;
        dnscheck::matches_question(&bytes, &wire).map_err(|_| DNS)?;
        bytes[..2].copy_from_slice(&query[..2]);
        // NXDOMAIN and policy responses are final. Retry a server failure only.
        if bytes[3] & 15 == 2 {
            return Err(DNS);
        }
        Ok(bytes)
    }
}

// Probe concurrently, retaining user order even if the backup responds first.
pub(in crate::dpi) struct Pool {
    servers: Vec<Option<Resolver>>,
    state: Mutex<(usize, Vec<Probe>)>,
}

impl Pool {
    pub(super) async fn probe(urls: Vec<String>) -> Result<Self, String> {
        let invalid = || util::i18n_error("backend.dns.badDoh");
        if !(1..=LIMIT).contains(&urls.len()) {
            return Err(invalid());
        }
        let endpoints = urls
            .iter()
            .map(|s| endpoint(s))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(invalid)?;
        let results = futures_util::future::join_all(endpoints.into_iter().map(|url| async move {
            let start = Instant::now();
            match tokio::time::timeout(TIMEOUT, Resolver::prepare(url)).await {
                Ok(Ok(server)) => (Some(server), Ok(start.elapsed().as_millis() as u64)),
                Ok(Err(key)) => (None, Err(key)),
                Err(_) => (None, Err(FAILED)),
            }
        }))
        .await;
        let (servers, probes): (Vec<_>, Vec<_>) = results.into_iter().unzip();
        let active = servers.iter().position(Option::is_some).unwrap_or(0);
        Ok(Self {
            servers,
            state: Mutex::new((active, probes)),
        })
    }

    pub(in crate::dpi) fn status(&self) -> (usize, Vec<Probe>) {
        self.state.lock_recover().clone()
    }

    pub(super) fn ensure_available(&self) -> Result<(), String> {
        let (active, probes) = self.status();
        probes[active].map(|_| ()).map_err(util::i18n_error)
    }

    pub(super) async fn exchange(&self, query: &[u8]) -> Option<Vec<u8>> {
        let first = self.state.lock_recover().0;
        let count = self.servers.len();
        for offset in 0..count {
            let index = (first + offset) % count;
            let Some(server) = &self.servers[index] else {
                continue;
            };
            let start = Instant::now();
            let result = server.exchange(query).await;
            let mut state = self.state.lock_recover();
            match result {
                Ok(answer) => {
                    if state.0 == first {
                        state.0 = index;
                    }
                    if state.1[index].is_err() {
                        state.1[index] = Ok(start.elapsed().as_millis() as u64);
                    }
                    return Some(answer);
                }
                Err(key) => state.1[index] = Err(key),
            }
        }
        None
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Test only the wire exchange over loopback. Real endpoints require HTTPS.
    async fn stub(mut query: Vec<u8>, rcode: u8) -> Resolver {
        query[..2].fill(0);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(&query) {
                if socket.read_buf(&mut request).await.unwrap() == 0 || request.len() > 4096 {
                    return;
                }
            }
            let mut answer = query;
            answer[2] |= 0x80;
            answer[3] = rcode;
            if rcode == 0 {
                answer[7] = 1;
                answer.extend([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 192, 0, 2, 42]);
            }
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: {MEDIA}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", answer.len());
            socket.write_all(headers.as_bytes()).await.unwrap();
            socket.write_all(&answer).await.unwrap();
        });
        Resolver {
            client: util::direct_client_builder()
                .timeout(TIMEOUT)
                .build()
                .unwrap(),
            url: format!("http://{addr}/dns-query").parse().unwrap(),
        }
    }

    pub(in crate::dpi::doh) async fn local_pool(query: Vec<u8>) -> Pool {
        Pool {
            servers: vec![Some(stub(query, 0).await)],
            state: Mutex::new((0, vec![Ok(1)])),
        }
    }

    #[tokio::test]
    async fn retries_servfail_and_keeps_nxdomain_from_backup() {
        let query = dnscheck::build_dns_query("example.com").unwrap();
        let primary = stub(query.clone(), 2).await;
        let backup = stub(query.clone(), 3).await;
        let pool = Pool {
            servers: vec![Some(primary), None, Some(backup)],
            state: Mutex::new((0, vec![Ok(9), Err(TLS), Ok(42)])),
        };
        let answer = pool.exchange(&query).await.unwrap();
        assert_eq!(answer[3], 3);
        assert_eq!(answer[..2], query[..2]);
        assert_eq!(pool.status(), (2, vec![Err(DNS), Err(TLS), Ok(42)]));
    }

    #[tokio::test]
    async fn invalid_lists_fail_before_network_access() {
        assert!(Pool::probe(Vec::new()).await.is_err());
        assert!(
            Pool::probe(vec!["https://1.1.1.1/dns-query".into(); LIMIT + 1])
                .await
                .is_err()
        );
        let pool = Pool {
            servers: vec![None],
            state: Mutex::new((0, vec![Err(TLS)])),
        };
        assert_eq!(pool.ensure_available().unwrap_err(), "[[dpi.doh.tls]]");
    }

    #[test]
    fn validates_doh_destinations_before_any_lookup() {
        for raw in [
            "https://dns.example.org:8443/custom",
            "https://[2606:4700:4700::1111]/dns-query",
            "https://1.1.1.1/dns-query",
        ] {
            assert!(endpoint(raw).is_some());
        }
        for raw in [
            "http://dns.example.org/",
            "https://bad@dns.example.org/",
            "https://169.254.169.254/",
            "https://[fe80::1]/",
            "https://test.local:0/",
            "https://host/",
            "https://dns.example.org/?key=x",
            "https://dns.example.org/#x",
        ] {
            assert!(endpoint(raw).is_none());
        }
    }
}

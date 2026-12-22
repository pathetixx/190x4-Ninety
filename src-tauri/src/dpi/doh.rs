//! Session-scoped DoH for ordinary UDP DNS. No adapter, registry or DNS
//! policy writes: closing the WinDivert handle restores the original path.
use crate::{dnscheck, util};
use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

mod divert;
use divert::Driver;

const MAX_PENDING: usize = 64;
const MEDIA: &str = "application/dns-message";

fn unavailable() -> String {
    util::i18n_error("dpi.doh.failed")
}

#[derive(Clone)]
struct Resolver {
    client: reqwest::Client,
    url: reqwest::Url,
}

impl Resolver {
    async fn prepare(ip: IpAddr) -> Option<Self> {
        // A literal IP avoids recursively intercepting our own bootstrap.
        if dnscheck::is_impossible_resolver_ip(ip) {
            return None;
        }
        let authority = match ip {
            IpAddr::V4(v) => v.to_string(),
            IpAddr::V6(v) => format!("[{v}]"),
        };
        let resolver = Self {
            url: format!("https://{authority}/dns-query").parse().ok()?,
            client: util::direct_client_builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(3))
                .build()
                .ok()?,
        };
        // Test the same transport before capturing the first system query.
        let query = dnscheck::build_dns_query("example.com").ok()?;
        let answer = resolver.exchange(&query).await?;
        dnscheck::validate_dns_response(&answer, &query).ok()?;
        Some(resolver)
    }

    async fn exchange(&self, query: &[u8]) -> Option<Vec<u8>> {
        let response = self
            .client
            .post(self.url.clone())
            .header("Accept", MEDIA)
            .header("Content-Type", MEDIA)
            .body(query.to_vec())
            .send()
            .await
            .ok()?;
        if !response.status().is_success()
            || !response
                .headers()
                .get("content-type")?
                .to_str()
                .ok()?
                .split(';')
                .next()?
                .trim()
                .eq_ignore_ascii_case(MEDIA)
        {
            return None;
        }
        let bytes = util::read_response_capped(response, 65535, "DoH")
            .await
            .ok()?;
        // Negative replies (including NXDOMAIN) are valid for real traffic.
        dnscheck::matches_question(&bytes, query).ok()?;
        Some(bytes)
    }
}

// Offset of the UDP header for simple IPv4/IPv6 datagrams. Pass IP options,
// extension headers and fragments through rather than reflecting them.
fn udp_offset(packet: &[u8]) -> Option<usize> {
    let n = match *packet.first()? {
        0x45 if packet.len() >= 28
            && packet[9] == 17
            && packet[6] & 0x3f == 0
            && packet[7] == 0
            && word(packet, 2) == packet.len() =>
        {
            20
        }
        v if v >> 4 == 6
            && packet.len() >= 48
            && packet[6] == 17
            && word(packet, 4) + 40 == packet.len() =>
        {
            40
        }
        _ => return None,
    };
    (word(packet, n + 2) == 53 && word(packet, n + 4) == packet.len() - n).then_some(n)
}

fn word(bytes: &[u8], offset: usize) -> usize {
    u16::from_be_bytes([bytes[offset], bytes[offset + 1]]) as usize
}

// Leave single-label, local discovery and reverse lookups with the LAN.
// Only accept one plain IN question. Never forward dynamic updates.
fn question_end(q: &[u8]) -> Option<usize> {
    if q.len() < 17 || q[2] & 0xf8 != 0 || q[4..10] != [0, 1, 0, 0, 0, 0] {
        return None;
    }
    let mut pos = 12;
    let mut labels = 0;
    let mut last = &[][..];
    loop {
        let len = *q.get(pos)? as usize;
        pos += 1;
        if len == 0 {
            break;
        }
        if len > 63 || pos + len >= 267 {
            return None;
        }
        last = q.get(pos..pos + len)?;
        labels += 1;
        pos += len;
    }
    if labels < 2
        || pos + 4 > q.len()
        || word(q, pos + 2) != 1
        || [
            "local",
            "lan",
            "localhost",
            "home",
            "internal",
            "localdomain",
            "arpa",
            "corp",
        ]
        .iter()
        .any(|suffix| last.eq_ignore_ascii_case(suffix.as_bytes()))
    {
        return None;
    }
    Some(pos + 4)
}

// Return SERVFAIL on upstream failure, never replay the query in clear text.
// Keep the original question and discard additional records on failure.
fn reply(packet: &mut Vec<u8>, udp: usize, end: usize, answer: Option<Vec<u8>>) {
    let dns = udp + 8;
    if let Some(body) = answer.filter(|a| a.len() <= 65535 - dns) {
        packet.truncate(dns);
        packet.extend(body);
    } else {
        packet.truncate(dns + end);
        packet[dns + 2] = 0x80 | (packet[dns + 2] & 1);
        packet[dns + 3] = 0x82;
        packet[dns + 6..dns + 12].fill(0);
    }
    let udp_len = (packet.len() - udp) as u16;
    packet[udp + 4..udp + 6].copy_from_slice(&udp_len.to_be_bytes());
    packet[udp..udp + 4].rotate_left(2);
    if udp == 20 {
        packet[12..20].rotate_left(4);
        packet[2..4].copy_from_slice(&(udp_len + 20).to_be_bytes());
    } else {
        packet[8..40].rotate_left(16);
        packet[4..6].copy_from_slice(&udp_len.to_be_bytes());
    }
}

pub(super) struct Session {
    driver: Arc<Driver>,
    reader: Option<std::thread::JoinHandle<()>>,
    unhealthy: Arc<AtomicBool>,
}

impl Session {
    pub(super) async fn start(bin: &Path, ip: IpAddr) -> Result<Self, String> {
        let resolver = Resolver::prepare(ip).await.ok_or_else(unavailable)?;
        let driver = Arc::new(Driver::open(bin).ok_or_else(unavailable)?);
        let unhealthy = Arc::new(AtomicBool::new(false));
        let runtime = tokio::runtime::Handle::current();
        let capture = driver.clone();
        let failed = unhealthy.clone();
        let reader = std::thread::Builder::new()
            .name("dpi-doh".into())
            .spawn(move || {
                let mut tasks = tokio::task::JoinSet::new();
                let mut buffer = vec![0u8; 65575];
                while let Some((packet, addr)) = capture.recv(&mut buffer) {
                    let Some((udp, end)) = udp_offset(packet)
                        .and_then(|udp| question_end(&packet[udp + 8..]).map(|end| (udp, end)))
                    else {
                        if !capture.send(packet, addr, false) {
                            break;
                        }
                        continue;
                    };
                    while tasks.try_join_next().is_some() {}
                    let mut data = packet.to_vec();
                    if tasks.len() >= MAX_PENDING {
                        reply(&mut data, udp, end, None);
                        failed.store(true, Ordering::Relaxed);
                        if !capture.send(&mut data, addr, true) {
                            break;
                        }
                        continue;
                    }
                    let sender = Arc::downgrade(&capture);
                    let status = failed.clone();
                    let resolver = resolver.clone();
                    tasks.spawn_on(
                        async move {
                            let answer = resolver.exchange(&data[udp + 8..]).await;
                            let ok = answer.is_some();
                            reply(&mut data, udp, end, answer);
                            if let Some(sender) = sender.upgrade() {
                                let sent = sender.send(&mut data, addr, true);
                                status.store(!sent || !ok, Ordering::Relaxed);
                            }
                        },
                        &runtime,
                    );
                }
                // Dropping the JoinSet cancels outstanding HTTPS requests.
            })
            .map_err(|_| unavailable())?;
        Ok(Self {
            driver,
            reader: Some(reader),
            unhealthy,
        })
    }

    pub(super) fn unhealthy(&self) -> bool {
        self.unhealthy.load(Ordering::Relaxed)
            || self.reader.as_ref().is_some_and(|r| r.is_finished())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if self.driver.shutdown() {
            if let Some(reader) = self.reader.take() {
                let _ = reader.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn datagram(v6: bool, q: &[u8]) -> Vec<u8> {
        let udp = if v6 { 40 } else { 20 };
        let mut p = vec![0; udp + 8];
        let len = (8 + q.len()) as u16;
        if v6 {
            p[0] = 0x60;
            p[6] = 17;
            p[4..6].copy_from_slice(&len.to_be_bytes());
            p[8..24].fill(1);
            p[24..40].fill(2);
        } else {
            p[0] = 0x45;
            p[9] = 17;
            p[2..4].copy_from_slice(&(len + 20).to_be_bytes());
            p[12..16].fill(1);
            p[16..20].fill(2);
        }
        p[udp..udp + 4].copy_from_slice(&[0x90, 1, 0, 53]);
        p[udp + 4..udp + 6].copy_from_slice(&len.to_be_bytes());
        p.extend(q);
        p
    }

    #[test]
    fn local_names_updates_and_truncated_packets_pass_through() {
        for name in [
            "router",
            "printer.LOCAL",
            "home.lan",
            "x.in-addr.arpa",
            "x.ip6.arpa",
        ] {
            assert_eq!(
                question_end(&dnscheck::build_dns_query(name).unwrap()),
                None
            );
        }
        let mut q = dnscheck::build_dns_query("example.com").unwrap();
        for n in 0..q.len() {
            assert_eq!(question_end(&q[..n]), None);
        }
        q[2] = 0x28;
        assert_eq!(question_end(&q), None);
        let mut p = datagram(false, &q);
        for n in 0..p.len() {
            assert_eq!(udp_offset(&p[..n]), None);
        }
        p[6] = 0x20;
        assert_eq!(udp_offset(&p), None);
    }

    #[test]
    fn replies_reverse_endpoints_and_keep_negative_answers() {
        let q = dnscheck::build_dns_query("example.com").unwrap();
        let mut answer = q.clone();
        answer[2] |= 0x80;
        answer[3] = 3;
        assert!(dnscheck::matches_question(&answer, &q).is_ok());
        assert!(dnscheck::validate_dns_response(&answer, &q).is_err());
        for v6 in [false, true] {
            let mut p = datagram(v6, &q);
            let udp = udp_offset(&p).unwrap();
            reply(&mut p, udp, question_end(&q).unwrap(), Some(answer.clone()));
            let size = if v6 { 16 } else { 4 };
            assert_eq!(p[udp - 2 * size], 2);
            assert_eq!(p[udp - size], 1);
            assert_eq!(word(&p, udp), 53);
            assert_eq!(word(&p, udp + 2), 0x9001);
            assert_eq!(&p[udp + 8..], answer.as_slice());
        }
    }

    #[test]
    fn failure_is_servfail_with_correct_lengths_and_no_extra_records() {
        let mut q = dnscheck::build_dns_query("example.com").unwrap();
        let end = q.len();
        q[11] = 1;
        q.extend([0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0]);
        for v6 in [false, true] {
            let mut p = datagram(v6, &q);
            let udp = udp_offset(&p).unwrap();
            reply(&mut p, udp, question_end(&q).unwrap(), None);
            assert_eq!(word(&p, udp + 4), 8 + end);
            assert_eq!(
                word(&p, if v6 { 4 } else { 2 }),
                if v6 { 8 + end } else { 28 + end }
            );
            let dns = &p[udp + 8..];
            assert!(dnscheck::matches_question(dns, &q).is_ok());
            assert_eq!(dns[3] & 15, 2);
            assert_eq!(dns[11], 0);
        }
    }
}

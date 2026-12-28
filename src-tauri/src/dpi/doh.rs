//! Session-scoped DoH for ordinary UDP DNS. No adapter, registry or DNS
//! policy writes: closing the WinDivert handle restores the original path.
use crate::dnscheck;
use crate::util::{self, MutexExt};
use std::net::UdpSocket;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
mod divert;
mod resolver;
use divert::Driver;
use resolver::Pool;

const MAX_PENDING: usize = 64;

fn driver_error() -> String {
    util::i18n_error("dpi.doh.driver")
}

pub(super) async fn prepare(urls: Vec<String>) -> Result<Pool, String> {
    Pool::probe(urls).await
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

struct Traffic {
    pool: Pool,
    delivery: Delivery,
}

#[derive(Default)]
struct Delivery {
    unhealthy: AtomicBool,
    answered: AtomicU64,
}

impl Delivery {
    fn record(&self, delivered: bool) {
        if delivered {
            self.answered.fetch_add(1, Ordering::Relaxed);
        }
        self.unhealthy.store(!delivered, Ordering::Relaxed);
    }
}

pub(super) struct Session {
    // The reader owns capture. A failed reader must release the filter even
    // if the UI keeps this session around to display its last statistics.
    driver: Weak<Driver>,
    reader: Option<std::thread::JoinHandle<()>>,
    traffic: Arc<Mutex<Arc<Traffic>>>,
    generation: u64,
}

fn delivery_error() -> String {
    util::i18n_error("dpi.doh.delivery")
}

// Use a fresh socket and a documentation address, never the user's DNS or a
// public UDP resolver. Only a packet seen by this reader can pass the check.
fn check_socket() -> Result<UdpSocket, String> {
    let socket = UdpSocket::bind("0.0.0.0:0").map_err(|_| delivery_error())?;
    socket
        .connect("192.0.2.1:53")
        .map_err(|_| delivery_error())?;
    socket
        .set_read_timeout(Some(Duration::from_millis(3500)))
        .map_err(|_| delivery_error())?;
    Ok(socket)
}

impl Session {
    fn open(bin: &Path, generation: u64, route: Arc<Traffic>) -> Result<Self, String> {
        let socket = check_socket()?;
        let driver = Driver::open(bin).ok_or_else(driver_error)?;
        Self::start(driver, generation, route, socket)
    }

    fn start(
        driver: Driver,
        generation: u64,
        route: Arc<Traffic>,
        socket: UdpSocket,
    ) -> Result<Self, String> {
        let port = socket.local_addr().map_err(|_| delivery_error())?.port();
        let query = dnscheck::build_dns_query("example.com")?;
        let marker = query.clone();
        let verified = Arc::new(AtomicBool::new(false));
        let delivered = verified.clone();
        let capture = Arc::new(driver);
        let driver = Arc::downgrade(&capture);
        let traffic = Arc::new(Mutex::new(route));
        let current = traffic.clone();
        let runtime = tokio::runtime::Handle::current();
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
                    let route = current.lock_recover().clone();
                    if tasks.len() >= MAX_PENDING {
                        reply(&mut data, udp, end, None);
                        route.delivery.record(false);
                        if !capture.send(&mut data, addr, true) {
                            break;
                        }
                        continue;
                    }
                    let check = (udp == 20
                        && word(packet, udp) == usize::from(port)
                        && packet[16..20] == [192, 0, 2, 1]
                        && packet[udp + 8..] == marker)
                        .then(|| delivered.clone());
                    let sender = Arc::downgrade(&capture);
                    tasks.spawn_on(
                        async move {
                            let answer = route.pool.exchange(&data[udp + 8..]).await;
                            let ok = answer.as_ref().is_some_and(|a| a.len() <= 65535 - udp - 8);
                            reply(&mut data, udp, end, answer);
                            if let Some(sender) = sender.upgrade() {
                                if let Some(check) = check {
                                    // Publish before injection: the receiving thread may
                                    // wake up before WinDivertSend returns.
                                    check.store(ok, Ordering::Release);
                                    sender.send(&mut data, addr, true);
                                } else {
                                    let sent = sender.send(&mut data, addr, true);
                                    route.delivery.record(sent && ok);
                                }
                            }
                        },
                        &runtime,
                    );
                }
                // Dropping the JoinSet cancels outstanding HTTPS requests.
            })
            .map_err(|_| driver_error())?;
        let session = Self {
            generation,
            traffic,
            driver,
            reader: Some(reader),
        };
        // A successful driver send does not guarantee delivery to Winsock.
        // Dropping the provisional session on error restores regular DNS.
        socket.send(&query).map_err(|_| delivery_error())?;
        let mut answer = [0; 4096];
        let size = socket.recv(&mut answer).map_err(|_| delivery_error())?;
        if !verified.load(Ordering::Acquire)
            || dnscheck::validate_dns_response(&answer[..size], &query).is_err()
            || session.finished()
        {
            return Err(delivery_error());
        }
        Ok(session)
    }

    fn finished(&self) -> bool {
        self.reader.as_ref().is_some_and(|r| r.is_finished())
    }

    fn shutdown(&mut self) -> Result<(), String> {
        if self.reader.is_some()
            && !self.finished()
            && self
                .driver
                .upgrade()
                .is_some_and(|driver| !driver.shutdown())
        {
            return Err(driver_error());
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        Ok(())
    }

    fn status(&self) -> super::DohStatus {
        let route = self.traffic.lock_recover();
        let (active, probes) = route.pool.status();
        super::DohStatus {
            generation: self.generation,
            failed: route.delivery.unhealthy.load(Ordering::Relaxed) || self.finished(),
            active,
            probes,
            answered: route.delivery.answered.load(Ordering::Relaxed),
        }
    }
}

#[derive(Default)]
pub(super) struct Control {
    revision: u64,
    session: Option<Session>,
}

impl Control {
    pub(super) fn reserve(&mut self) -> u64 {
        self.revision += 1;
        self.revision
    }

    pub(super) fn stop(&mut self) -> Result<(), String> {
        self.reserve();
        if let Some(session) = self.session.as_mut() {
            session.shutdown()?;
        }
        self.session = None;
        Ok(())
    }

    pub(super) fn status(&self) -> Option<super::DohStatus> {
        self.session.as_ref().map(Session::status)
    }

    pub(super) fn install(
        &mut self,
        bin: &Path,
        generation: u64,
        pool: Pool,
    ) -> Result<super::DohStatus, String> {
        if generation != self.revision {
            return Err(util::i18n_error("backend.dpi.cancelled"));
        }
        pool.ensure_available()?;
        let route = Arc::new(Traffic {
            pool,
            delivery: Delivery::default(),
        });
        if let Some(session) = self.session.as_mut().filter(|s| !s.finished()) {
            // Keep capture continuous. In-flight replies only affect their old counters.
            *session.traffic.lock_recover() = route;
            session.generation = generation;
            return Ok(session.status());
        }
        self.session = None;
        let session = Session::open(bin, generation, route)?;
        let status = session.status();
        self.session = Some(session);
        Ok(status)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn windows_dns_round_trip() {
        if std::env::var_os("NINETY_TEST_WINDIVERT").is_none() {
            return;
        }
        let socket = check_socket().unwrap();
        let port = socket.local_addr().unwrap().port();
        let filter = std::ffi::CString::new(format!(
            "({}) and ip.DstAddr == 192.0.2.1 and udp.SrcPort == {port}",
            divert::FILTER.to_str().unwrap()
        ))
        .unwrap();
        let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("dpi/bin");
        let driver = Driver::open_filtered(&bin, &filter).expect("open bundled WinDivert");
        let pool =
            resolver::tests::local_pool(dnscheck::build_dns_query("example.com").unwrap()).await;
        let route = Arc::new(Traffic {
            pool,
            delivery: Delivery::default(),
        });
        tokio::task::spawn_blocking(move || {
            let mut session = Session::start(driver, 1, route, socket).unwrap();
            assert_eq!(session.status().answered, 0);
            assert!(!session.status().failed);
            session.shutdown().unwrap();
            assert!(session.driver.upgrade().is_none());
        })
        .await
        .unwrap();
    }

    #[test]
    fn only_delivered_resolver_answers_count_and_success_clears_the_error() {
        let delivery = Delivery::default();
        delivery.record(true);
        delivery.record(false);
        assert!(delivery.unhealthy.load(Ordering::Relaxed));
        assert_eq!(delivery.answered.load(Ordering::Relaxed), 1);
        delivery.record(true);
        assert!(!delivery.unhealthy.load(Ordering::Relaxed));
        assert_eq!(delivery.answered.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn stopping_dns_invalidates_a_pending_start() {
        let mut control = Control::default();
        let pending = control.reserve();
        control.stop().unwrap();
        assert_ne!(control.revision, pending);
        assert!(control.status().is_none());
    }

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

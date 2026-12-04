// Ninety · user-defined DPI strategies.
//
// A custom strategy has the same shape as a built-in one: a name, a description,
// an `experimental` flag and the full winws2 argument list split into profiles
// by `--new`. The editor lets the user start from a built-in strategy and change
// only the profiles they need, so a tweak for one game never means retyping the
// profiles that keep sites, video and voice working.
//
// winws2 runs with administrator rights while the stored strategy lives in a
// directory a regular user can write, so it is never trusted on read. Every
// check and every launch re-parses it through an allowlist that is wider than
// the channel one (users paste zapret2 options the curated set doesn't use) but
// lets no file path, config file, process option or foreign Lua through:
// payloads resolve only inside our bin-data directory, lists only to the app's
// own list files, scripts only to the reviewed ones shipped with the app.
//
// A pasted Flowseal 2.x line is brought to the built-in form: blobs.lua and the
// inline `string.rep` Lua become explicit `--blob` options, the scripts the
// desync functions need are loaded in a fixed order, and the WinDivert
// interception (`--wf-tcp-out`/`--wf-udp-out`) is assembled from the profile
// filters, so a profile on a new port can't be left without packets. The app's
// own substitutions (paths, game filter, autolist gate, YouTube video mode, VPN
// endpoint exclusion) are applied at launch exactly as for built-in strategies.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::winws2::{
    self, DesyncError, LUA_FILES, MAX_STRATEGY_ARGS, MAX_STRATEGY_ARG_LEN, WS_ACTIONS, WS_OPTIONS,
    WS_PROFILE,
};

pub(super) const CUSTOM_ID_PREFIX: &str = "custom-";
pub(super) const MAX_CUSTOM_STRATEGIES: usize = 3;
pub(super) const MAX_CUSTOM_TEXT_BYTES: usize = 64 * 1024;
pub(super) const MAX_CUSTOM_NAME_CHARS: usize = 40;
pub(super) const MAX_CUSTOM_DESC_CHARS: usize = 300;
const CUSTOM_STORE_FILE: &str = "custom-strategies.json";
// 3: winws2 (zapret2) arguments. Items saved for the zapret1 engine stay in the
// file and are listed as made for the old engine until the user rebuilds them.
const CUSTOM_STORE_VERSION: u32 = 3;
// Reported issues are capped: one typo must not flood the editor.
const MAX_ISSUES: usize = 12;
const MAX_LIST_ITEMS: usize = 256;

const LUA_LIB: &str = "zapret-lib.lua";
const LUA_ANTIDPI: &str = "zapret-antidpi.lua";
// Flowseal's table of named payloads; it is replaced by explicit --blob options.
const BLOB_TABLE_SCRIPT: &str = "blobs.lua";
// The YouTube video profile (youtube-ws.json) filters TLS on this port.
const WS_PROFILE_TCP_PORT: &str = "443";

/// What the checker needs to know about the active strategy set.
pub(super) struct CheckContext<'a> {
    /// Whether a payload file is present in the active bin-data; launch-time
    /// callers that check files later pass `|_| true`.
    pub(super) bin_exists: &'a dyn Fn(&str) -> bool,
    /// The blobs.lua table of the active set (blob name → payload file).
    pub(super) blobs: &'a BTreeMap<String, String>,
}

/// A stored custom strategy, in the built-in strategy format plus its origin.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct CustomStrategy {
    pub(super) id: String,
    pub(super) name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(super) desc: String,
    #[serde(default)]
    pub(super) experimental: bool,
    // The built-in strategy the user started from. Only the editor uses it, to
    // mark which sections differ; the launch never reads the base.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) base: Option<String>,
    #[serde(default)]
    pub(super) args: Vec<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct CustomStore {
    // The file also carries a "version" (see save_store); serde skips it on read.
    #[serde(default)]
    pub(super) items: Vec<CustomStrategy>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Issue {
    pub(super) level: &'static str,
    pub(super) code: &'static str,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(super) arg: String,
    // Zero-based section index, when the issue belongs to one section.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) section: Option<usize>,
}

impl Issue {
    fn error(code: &'static str, arg: &str) -> Self {
        Self {
            level: "error",
            code,
            arg: shown_arg(arg),
            section: None,
        }
    }

    fn warn(code: &'static str) -> Self {
        Self {
            level: "warn",
            code,
            arg: String::new(),
            section: None,
        }
    }

    fn at(mut self, section: usize) -> Self {
        self.section = Some(section);
        self
    }

    pub(super) fn is_error(&self) -> bool {
        self.level == "error"
    }

    // Catalog token for the frontend localizer (see util::i18n_error).
    pub(super) fn token(&self) -> String {
        let key = format!("dpi.custom.issue.{}", self.code);
        crate::util::i18n_error_with(&key, &[("arg", &self.arg)])
    }
}

// The offending fragment as shown in the UI: bounded, single-line and free of
// the braces that would break the backend error token.
fn shown_arg(arg: &str) -> String {
    let clean: String = arg
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '{' | '}' | '[' | ']'))
        .collect();
    if clean.chars().count() > 80 {
        let mut short: String = clean.chars().take(77).collect();
        short.push('…');
        short
    } else {
        clean
    }
}

/// Name, description and flag carried by a pasted or imported JSON strategy.
#[derive(Debug, Default, Serialize)]
pub(super) struct Meta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) desc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) experimental: Option<bool>,
}

#[derive(Debug, Default, Serialize)]
pub(super) struct Report {
    pub(super) ok: bool,
    pub(super) issues: Vec<Issue>,
    // Canonical arguments of each section, without --wf-*-out and --new. The
    // first one opens with the global options (YouTube options marker, engine
    // settings, blobs, scripts).
    pub(super) sections: Vec<Vec<String>>,
    // Explicit --wf-*-out ports the section filters don't already imply (needed
    // only next to `*` or negated filters); kept with the stored strategy.
    pub(super) wf_extra: Vec<String>,
    // Final winws2 arguments before placeholder substitution (empty on error).
    pub(super) args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) meta: Option<Meta>,
    #[serde(skip)]
    pub(super) bins: Vec<String>,
}

impl Report {
    pub(super) fn first_error(&self) -> Option<&Issue> {
        self.issues.iter().find(|issue| issue.is_error())
    }

    /// The form a strategy is stored in: sections plus only the interception
    /// the filters can't imply. The full --wf-*-out is assembled on every
    /// launch, so deleting a section also drops its ports.
    pub(super) fn stored_args(&self) -> Vec<String> {
        let mut out = self.wf_extra.clone();
        for (index, section) in self.sections.iter().enumerate() {
            if index > 0 {
                out.push("--new".to_string());
            }
            out.extend(section.iter().cloned());
        }
        out
    }

    fn push(&mut self, issue: Issue) {
        if self.issues.len() < MAX_ISSUES && !self.issues.contains(&issue) {
            self.issues.push(issue);
        }
    }

    fn add_bin(&mut self, name: &str) {
        if !self.bins.iter().any(|known| known == name) {
            self.bins.push(name.to_string());
        }
    }
}

// ── Input ──────────────────────────────────────────────────────────────

/// Split pasted text into winws2 tokens. Understands double and single quotes,
/// the cmd escape (`^&` → `&`), .bat line continuations (`^`) and comment
/// lines (`#`, `::`, `//`, `rem`).
fn tokenize(text: &str) -> Result<Vec<String>, Issue> {
    let mut tokens = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        let lower = line.to_ascii_lowercase();
        if line.is_empty()
            || line.starts_with('#')
            || line.starts_with("::")
            || line.starts_with("//")
            || lower == "rem"
            || lower.starts_with("rem ")
        {
            continue;
        }
        let mut current = String::new();
        let mut in_token = false;
        let mut quote: Option<char> = None;
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            match quote {
                Some(q) if c == q => quote = None,
                Some(_) => current.push(c),
                None if c == '"' || c == '\'' => {
                    quote = Some(c);
                    in_token = true;
                }
                None if c == '^' && chars.peek().is_some_and(|next| !next.is_whitespace()) => {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                    in_token = true;
                }
                // A `^` before a space or at the end of the line continues the
                // command on the next line: it only separates tokens.
                None if c.is_whitespace() || c == '^' => {
                    if in_token {
                        tokens.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                }
                None => {
                    current.push(c);
                    in_token = true;
                }
            }
        }
        if quote.is_some() {
            return Err(Issue::error("quote", line));
        }
        if in_token {
            tokens.push(current);
        }
    }
    Ok(tokens)
}

fn is_option_token(token: &str) -> bool {
    token.starts_with("--") || token == WS_OPTIONS || token == WS_PROFILE
}

/// Drop a leading launcher (`winws2.exe`, `start "zapret" /min
/// "%BIN%winws2.exe"`, a whole .bat file before it) so a Flowseal file can be
/// pasted as is. A zapret1 launcher means the line is for the old engine;
/// anything else before the first option is a mistake and is reported, not
/// silently skipped.
fn strip_launcher(tokens: Vec<String>) -> Result<Vec<String>, Issue> {
    let first_option = tokens
        .iter()
        .position(|t| is_option_token(t))
        .unwrap_or(tokens.len());
    if first_option == 0 {
        return Ok(tokens);
    }
    let engine = |token: &String, name: &str| {
        let lower = token.to_ascii_lowercase();
        lower == name || lower.ends_with(&format!("{name}.exe"))
    };
    let head = &tokens[..first_option];
    if let Some(end) = head.iter().rposition(|t| engine(t, "winws2")) {
        return Ok(tokens.into_iter().skip(end + 1).collect());
    }
    if let Some(old) = head.iter().find(|&t| engine(t, "winws")) {
        return Err(Issue::error("legacy", old));
    }
    Err(Issue::error("stray", &tokens[0]))
}

#[derive(Deserialize)]
struct JsonStrategy {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    desc: Option<String>,
    #[serde(default)]
    experimental: Option<bool>,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum JsonInput {
    Strategy(JsonStrategy),
    Args(Vec<String>),
    // strategies.json: the first strategy is taken.
    Set(Vec<JsonStrategy>),
}

/// Text, a .bat line or JSON in the built-in strategy format → tokens.
fn parse_input(text: &str) -> Result<(Vec<String>, Option<Meta>), Issue> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        let parsed: JsonInput =
            serde_json::from_str(trimmed).map_err(|e| Issue::error("json", &e.to_string()))?;
        let strategy = match parsed {
            JsonInput::Args(args) => return Ok((args, None)),
            JsonInput::Strategy(strategy) => strategy,
            JsonInput::Set(mut set) => {
                if set.is_empty() {
                    return Err(Issue::error("empty", ""));
                }
                set.swap_remove(0)
            }
        };
        let meta = Meta {
            name: strategy.name,
            desc: strategy.desc,
            experimental: strategy.experimental,
        };
        return Ok((strategy.args, Some(meta)));
    }
    let tokens = strip_launcher(tokenize(trimmed)?)?;
    Ok((tokens, None))
}

// ── Option schema ──────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum Proto {
    Tcp,
    Udp,
}

#[derive(Clone, Copy)]
enum Kind {
    Separator,
    // Global, no value or 0|1.
    Bool01,
    // Global, seconds.
    Lifetime,
    Name,
    Template,
    L3,
    L7,
    FilterPorts(Proto),
    WfPorts(Proto),
    Payload,
    Range,
    // One of the app's list files, see winws2::allowed_list_values.
    ListFile,
    Domains,
    Ips,
    Desync,
    LuaInit,
    Blob,
}

/// What a checked option becomes in the canonical strategy.
enum Parsed {
    Separator,
    // An option of the current profile.
    Arg(String),
    // A global option, moved to the head of the strategy.
    Global(String),
    // Explicit interception ports.
    Wf(Proto, String),
    Blob(String),
    // A blob converted from inline Lua.
    InlineBlob(String),
    Script(&'static str),
    BlobTable,
}

const L3: &[&str] = &["ipv4", "ipv6"];

// Options that write files, read arbitrary files, replace the WinDivert filter
// or are driven by the app itself (autolist, logs, interception). They exist in
// winws2, so they get a clearer message than "unknown".
const MANAGED: &[&str] = &[
    "--debug",
    "--dry-run",
    "--version",
    "--daemon",
    "--pidfile",
    "--chdir",
    "--comment",
    "--intercept",
    "--server",
    "--user",
    "--uid",
    "--writable",
    "--lua-gc",
    "--ctrack-timeouts",
    "--ctrack-disable",
    "--wf-raw",
    "--wf-raw-part",
    "--wf-raw-filter",
    "--wf-save",
    "--wf-iface",
    "--wf-filter-lan",
    "--wf-filter-loopback",
    "--wf-dup-check",
    "--wf-priority",
    "--wf-tcp-in",
    "--wf-udp-in",
    "--wf-icmp-in",
    "--wf-icmp-out",
    "--wf-ipp-in",
    "--wf-ipp-out",
    "--ssid-filter",
    "--ssid-filter-neg",
    "--filter-ssid",
    "--filter-ssid-neg",
    "--nlm-filter",
    "--nlm-filter-neg",
    "--nlm-list",
];

// zapret1 (winws) options with no winws2 counterpart: their work moved into Lua
// desync functions, so such a line is for the old engine as a whole.
const LEGACY_FLAGS: &[&str] = &[
    "--wf-tcp",
    "--wf-udp",
    "--hostcase",
    "--hostspell",
    "--hostnospace",
    "--domcase",
    "--methodeol",
    "--synack-split",
    "--ip-id",
];
const LEGACY_PREFIXES: &[&str] = &["--dpi-desync", "--dup", "--orig-", "--wssize"];

// Desync functions and arguments that run code or call a function by name.
// They get "unsafe" instead of "not supported".
const UNSAFE_LUA_FUNCS: &[&str] = &["luaexec", "orchestrate", "tls_client_hello_clone"];
const UNSAFE_LUA_KEYS: &[&str] = &["fool", "ipfrag", "code"];

const LUA_DIR_PREFIXES: [&str; 5] = ["%LUA%", "..\\lua\\", "../lua/", "lua\\", "lua/"];
const BIN_DIR_PREFIXES: [&str; 5] = ["%BIN%", "..\\bin\\", "../bin/", "bin\\", "bin/"];

fn is_legacy(flag: &str) -> bool {
    LEGACY_FLAGS.contains(&flag) || LEGACY_PREFIXES.iter().any(|p| flag.starts_with(p))
}

fn kind_of(flag: &str) -> Option<Kind> {
    use Kind::*;
    Some(match flag {
        "--new" => Separator,
        "--wf-tcp-empty" | "--ipcache-hostname" => Bool01,
        "--ipcache-lifetime" => Lifetime,
        "--name" => Name,
        "--template" | "--import" => Template,
        "--filter-l3" | "--wf-l3" => L3,
        "--filter-l7" => L7,
        "--filter-tcp" => FilterPorts(Proto::Tcp),
        "--filter-udp" => FilterPorts(Proto::Udp),
        "--wf-tcp-out" => WfPorts(Proto::Tcp),
        "--wf-udp-out" => WfPorts(Proto::Udp),
        "--payload" => Payload,
        "--in-range" | "--out-range" => Range,
        "--hostlist" | "--hostlist-exclude" | "--ipset" | "--ipset-exclude" => ListFile,
        "--hostlist-domains" | "--hostlist-exclude-domains" => Domains,
        "--ipset-ip" | "--ipset-exclude-ip" => Ips,
        "--lua-desync" => Desync,
        "--lua-init" => LuaInit,
        "--blob" => Blob,
        _ => return None,
    })
}

fn takes_value(kind: Kind) -> bool {
    !matches!(kind, Kind::Separator | Kind::Bool01)
}

// ── Value validators ───────────────────────────────────────────────────

fn hex_digits(raw: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

fn enum_list(raw: &str, allowed: &[&str]) -> bool {
    !raw.is_empty() && raw.split(',').all(|item| allowed.contains(&item))
}

/// Profile filters accept `*` and negated (`~`) items, the interception list
/// only negated ones.
fn port_list(raw: &str, proto: Proto, filter: bool) -> bool {
    let items: Vec<&str> = raw.split(',').collect();
    items.len() <= 64
        && items.iter().all(|item| {
            match (proto, *item) {
                (_, "%GameFilter%")
                | (Proto::Tcp, "%GameFilterTCP%")
                | (Proto::Udp, "%GameFilterUDP%") => return true,
                (_, "*") => return filter,
                _ => {}
            }
            let item = item.strip_prefix('~').unwrap_or(item);
            let (start, end) = item.split_once('-').unwrap_or((item, item));
            let port = |p: &str| -> Option<u32> {
                if winws2::digits(p, 5) {
                    p.parse().ok()
                } else {
                    None
                }
            };
            match (port(start), port(end)) {
                (Some(start), Some(end)) => (1..=end).contains(&start) && end <= 65535,
                _ => false,
            }
        })
}

// Hostname label rules plus a punycode top-level domain (xn--p1ai), which the
// channel validator doesn't need but Russian users do.
fn domain(raw: &str) -> bool {
    let labels: Vec<&str> = raw.split('.').collect();
    let Some((tld, rest)) = labels.split_last() else {
        return false;
    };
    let label_ok = |label: &str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let tld_ok = ((2..=63).contains(&tld.len()) && tld.bytes().all(|b| b.is_ascii_alphabetic()))
        || (tld.to_ascii_lowercase().starts_with("xn--") && label_ok(tld));
    raw.len() <= 253 && !rest.is_empty() && tld_ok && rest.iter().all(|label| label_ok(label))
}

fn domains(raw: &str) -> Option<String> {
    let items: Vec<&str> = raw.split(',').collect();
    (items.len() <= MAX_LIST_ITEMS && items.iter().all(|item| domain(item)))
        .then(|| raw.to_ascii_lowercase())
}

fn ip_entry(raw: &str) -> bool {
    let (addr, prefix) = match raw.split_once('/') {
        Some((addr, prefix)) => (addr, Some(prefix)),
        None => (raw, None),
    };
    let Ok(addr) = addr.parse::<std::net::IpAddr>() else {
        return false;
    };
    let max = if addr.is_ipv4() { 32 } else { 128 };
    prefix.is_none_or(|p| winws2::digits(p, 3) && p.parse::<u32>().is_ok_and(|v| v <= max))
}

fn ips(raw: &str) -> bool {
    let items: Vec<&str> = raw.split(',').collect();
    items.len() <= MAX_LIST_ITEMS && items.iter().all(|item| ip_entry(item))
}

fn list_file(flag: &str, raw: &str) -> Result<String, &'static str> {
    let allowed = winws2::allowed_list_values(flag).ok_or("list")?;
    let name = raw
        .strip_prefix("%LISTS%")
        .or_else(|| raw.strip_prefix("lists\\"))
        .or_else(|| raw.strip_prefix("lists/"))
        .unwrap_or(raw);
    allowed
        .iter()
        .find(|entry| {
            entry
                .strip_prefix("%LISTS%")
                .is_some_and(|known| known.eq_ignore_ascii_case(name))
        })
        .map(|entry| entry.to_string())
        .ok_or("list")
}

/// `--lua-desync=func[:key[=value]...]` with the reviewed functions and
/// arguments only (winws2::check_desync), with a precise reason on refusal.
fn desync(value: &str) -> Result<(), &'static str> {
    winws2::check_desync(value).map_err(|error| {
        let mut parts = value.split(':');
        let func = parts.next().unwrap_or(value);
        let unsafe_key = parts.any(|part| {
            let key = part.split_once('=').map_or(part, |(key, _)| key);
            UNSAFE_LUA_KEYS.contains(&key)
        });
        match error {
            DesyncError::Func if UNSAFE_LUA_FUNCS.contains(&func) => "luaUnsafe",
            DesyncError::Func => "desyncFunc",
            DesyncError::Key if unsafe_key => "luaUnsafe",
            DesyncError::Key => "desyncArg",
            DesyncError::Value => "value",
        }
    })
}

/// `--lua-init`: a script shipped with the app, Flowseal's blobs.lua (replaced
/// by explicit blobs) or the one inline form Flowseal uses. Any other Lua is
/// refused: it would run inside the elevated engine.
fn lua_init(value: &str) -> Result<Parsed, &'static str> {
    let Some(path) = value.strip_prefix('@') else {
        return inline_blob(value)
            .map(Parsed::InlineBlob)
            .ok_or("luaInline");
    };
    let name = LUA_DIR_PREFIXES
        .iter()
        .find_map(|prefix| path.strip_prefix(prefix))
        .unwrap_or(path);
    if name.contains(['/', '\\', ':', '%']) {
        return Err("luaFile");
    }
    if name.eq_ignore_ascii_case(BLOB_TABLE_SCRIPT) {
        return Ok(Parsed::BlobTable);
    }
    LUA_FILES
        .iter()
        .copied()
        .find(|file| file.eq_ignore_ascii_case(name))
        .map(Parsed::Script)
        .ok_or("luaFile")
}

/// `NAME=string.rep(string.char(N),K)` — the only inline Lua Flowseal ships —
/// as the equivalent hex blob, without running code. Mirror of
/// gen_strategies.py::inline_blob.
fn inline_blob(value: &str) -> Option<String> {
    let (name, expr) = value.split_once('=')?;
    let name = name.trim();
    if !winws2::blob_name(name) || winws2::reserved_blob(name) {
        return None;
    }
    let expr: String = expr.chars().filter(|c| !c.is_whitespace()).collect();
    let inner = expr
        .strip_prefix("string.rep(string.char(")?
        .strip_suffix(')')?;
    let (byte, count) = inner.split_once("),")?;
    if !winws2::digits(byte, 3) || !winws2::digits(count, 4) {
        return None;
    }
    let byte: u8 = byte.parse().ok()?;
    let count: usize = count.parse().ok()?;
    if !(1..=2048).contains(&count) {
        return None;
    }
    Some(format!(
        "--blob={name}:0x{}",
        format!("{byte:02x}").repeat(count)
    ))
}

/// `--blob=name:0xHEX` or `--blob=name:@file.bin`. Files are rewritten to
/// `@%BIN%` so they resolve only inside our bin-data directory.
fn blob(value: &str, report: &mut Report) -> Result<String, &'static str> {
    let (name, source) = value.split_once(':').ok_or("value")?;
    if !winws2::blob_name(name) || winws2::reserved_blob(name) {
        return Err("value");
    }
    if let Some(hex) = source.strip_prefix("0x") {
        return if winws2::safe_hex(source) && hex.len() % 2 == 0 {
            Ok(format!("--blob={name}:{source}"))
        } else {
            Err("value")
        };
    }
    let path = source.strip_prefix('@').ok_or("value")?;
    let file = BIN_DIR_PREFIXES
        .iter()
        .find_map(|prefix| path.strip_prefix(prefix))
        .unwrap_or(path);
    if file.contains(['/', '\\', ':', '%']) {
        return Err("path");
    }
    if !super::valid_bin_filename(file) || file.contains("..") {
        return Err("value");
    }
    report.add_bin(file);
    Ok(format!("--blob={name}:@%BIN%{file}"))
}

/// Check one option and return what it becomes in the canonical strategy.
fn canonical_arg(
    flag: &str,
    value: Option<&str>,
    report: &mut Report,
) -> Result<Parsed, &'static str> {
    if MANAGED.contains(&flag) || flag.starts_with("--hostlist-auto") {
        return Err("managed");
    }
    let kind = kind_of(flag).ok_or("unknown")?;
    let Some(value) = value else {
        return match kind {
            Kind::Separator => Ok(Parsed::Separator),
            Kind::Bool01 => Ok(Parsed::Global(format!("{flag}=1"))),
            _ => Err("noValue"),
        };
    };
    if value.len() > MAX_STRATEGY_ARG_LEN || value.contains(['\0', '\r', '\n']) {
        return Err("value");
    }
    let checked = |valid: bool, global: bool| {
        let arg = format!("{flag}={value}");
        match (valid, global) {
            (false, _) => Err("value"),
            (true, true) => Ok(Parsed::Global(arg)),
            (true, false) => Ok(Parsed::Arg(arg)),
        }
    };
    match kind {
        Kind::Separator => Err("value"),
        Kind::Bool01 => checked(matches!(value, "0" | "1"), true),
        Kind::Lifetime => checked(winws2::bounded_int(value, 0, 2_147_483_647), true),
        Kind::Name => checked(winws2::profile_name(value), false),
        Kind::Template => checked(winws2::template_name(value), false),
        Kind::L3 => checked(enum_list(value, L3), flag == "--wf-l3"),
        Kind::L7 => checked(winws2::valid_l7(value), false),
        Kind::FilterPorts(proto) => checked(port_list(value, proto, true), false),
        Kind::WfPorts(proto) => {
            if port_list(value, proto, false) {
                Ok(Parsed::Wf(proto, value.to_string()))
            } else {
                Err("value")
            }
        }
        Kind::Payload => checked(winws2::valid_payload(value), false),
        Kind::Range => checked(winws2::valid_range(value), false),
        Kind::ListFile => list_file(flag, value).map(|v| Parsed::Arg(format!("{flag}={v}"))),
        Kind::Domains => domains(value)
            .map(|v| Parsed::Arg(format!("{flag}={v}")))
            .ok_or("value"),
        Kind::Ips => checked(ips(value), false),
        Kind::Desync => desync(value).map(|()| Parsed::Arg(format!("{flag}={value}"))),
        Kind::LuaInit => lua_init(value),
        Kind::Blob => blob(value, report).map(Parsed::Blob),
    }
}

fn valid_flag_name(flag: &str) -> bool {
    flag.len() > 2
        && flag.len() <= 64
        && flag[2..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// ── Collection ─────────────────────────────────────────────────────────

#[derive(Default)]
struct RawSection {
    // Profile options in their order; the YouTube profile marker, when
    // present, is the first one.
    args: Vec<String>,
    // Every token the section had, global options included.
    tokens: usize,
}

impl RawSection {
    fn has_ws_profile(&self) -> bool {
        self.args.first().is_some_and(|arg| arg == WS_PROFILE)
    }

    // The profile's own options, without the YouTube profile marker.
    fn own(&self) -> &[String] {
        if self.has_ws_profile() {
            &self.args[1..]
        } else {
            &self.args
        }
    }

    fn template(&self) -> Option<&str> {
        self.args
            .iter()
            .find_map(|arg| arg.strip_prefix("--template="))
    }
}

enum BlobSlot {
    Explicit(String),
    // Where blobs.lua was loaded.
    Table,
}

#[derive(Default)]
struct Collected {
    // Split by --new exactly as typed, so issue indices match the editor's
    // sections.
    sections: Vec<RawSection>,
    ws_options: bool,
    blobs: Vec<BlobSlot>,
    inline: Vec<String>,
    scripts: Vec<&'static str>,
    globals: Vec<String>,
    wf_tcp: Vec<String>,
    wf_udp: Vec<String>,
}

fn push_ports(into: &mut Vec<String>, value: &str) {
    for item in value.split(',') {
        if !item.is_empty() && !into.iter().any(|known| known == item) {
            into.push(item.to_string());
        }
    }
}

/// Tokens → checked options, sorted into profile options and the global ones
/// the canonical form gathers at its head. Accepts both `--flag=value` and
/// `--flag value`. Issues carry the index of the section (counted by `--new`)
/// they occur in.
fn collect(tokens: &[String], report: &mut Report) -> Collected {
    let mut c = Collected {
        sections: vec![RawSection::default()],
        ..Collected::default()
    };
    let mut legacy = false;
    let mut i = 0;
    while i < tokens.len() {
        let token = &tokens[i];
        i += 1;
        let index = c.sections.len() - 1;
        if token != "--new" {
            c.sections[index].tokens += 1;
        }
        if token == WS_OPTIONS {
            if c.ws_options {
                report.push(Issue::error("wsMarker", token).at(index));
            }
            c.ws_options = true;
            continue;
        }
        if token == WS_PROFILE {
            // The marker expands into a whole profile ending with --new, so
            // it must open its section; there is one YouTube profile.
            let taken = c.sections.iter().any(RawSection::has_ws_profile);
            if taken || !c.sections[index].args.is_empty() {
                report.push(Issue::error("wsMarker", token).at(index));
            } else {
                c.sections[index].args.push(token.clone());
            }
            continue;
        }
        if token == WS_ACTIONS {
            report.push(Issue::error("wsMarker", token).at(index));
            continue;
        }
        if !token.starts_with("--") {
            report.push(Issue::error("stray", token).at(index));
            continue;
        }
        let (flag, mut value) = match token.split_once('=') {
            Some((flag, value)) => (flag, Some(value.to_string())),
            None => (token.as_str(), None),
        };
        if !valid_flag_name(flag) {
            report.push(Issue::error("unknown", token).at(index));
            continue;
        }
        if is_legacy(flag) {
            // One message is enough: the whole line is for the old engine.
            if value.is_none() && tokens.get(i).is_some_and(|next| !is_option_token(next)) {
                i += 1;
            }
            if !legacy {
                legacy = true;
                report.push(Issue::error("legacy", flag));
            }
            continue;
        }
        let wants_value = value.is_none() && kind_of(flag).is_some_and(takes_value);
        if wants_value {
            if let Some(next) = tokens.get(i).filter(|next| !is_option_token(next)) {
                value = Some(next.clone());
                i += 1;
            }
        }
        let shown = match &value {
            Some(v) => format!("{flag}={v}"),
            None => flag.to_string(),
        };
        match canonical_arg(flag, value.as_deref(), report) {
            Ok(Parsed::Separator) => c.sections.push(RawSection::default()),
            Ok(Parsed::Arg(arg)) => c.sections[index].args.push(arg),
            Ok(Parsed::Global(arg)) => {
                if !c.globals.contains(&arg) {
                    c.globals.push(arg);
                }
            }
            Ok(Parsed::Wf(proto, ports)) => {
                let into = match proto {
                    Proto::Tcp => &mut c.wf_tcp,
                    Proto::Udp => &mut c.wf_udp,
                };
                push_ports(into, &ports);
            }
            Ok(Parsed::Blob(arg)) => c.blobs.push(BlobSlot::Explicit(arg)),
            Ok(Parsed::InlineBlob(arg)) => c.inline.push(arg),
            Ok(Parsed::BlobTable) => {
                if !c.blobs.iter().any(|slot| matches!(slot, BlobSlot::Table)) {
                    c.blobs.push(BlobSlot::Table);
                }
            }
            Ok(Parsed::Script(name)) => {
                if !c.scripts.contains(&name) {
                    c.scripts.push(name);
                }
            }
            Err(code) => report.push(Issue::error(code, &shown).at(index)),
        }
    }
    c
}

// ── Assembly ───────────────────────────────────────────────────────────

fn flag_of(arg: &str) -> &str {
    arg.split('=').next().unwrap_or(arg)
}

fn value_of<'a>(arg: &'a str, flag: &str) -> Option<&'a str> {
    arg.strip_prefix(flag)?.strip_prefix('=')
}

fn blob_arg_name(arg: &str) -> &str {
    arg.strip_prefix("--blob=")
        .and_then(|value| value.split_once(':'))
        .map_or("", |(name, _)| name)
}

fn desync_values(sections: &[RawSection]) -> impl Iterator<Item = (usize, &str)> {
    sections.iter().enumerate().flat_map(|(index, section)| {
        section
            .own()
            .iter()
            .filter_map(move |arg| value_of(arg, "--lua-desync").map(|value| (index, value)))
    })
}

/// Templates are defined once and imported only after their definition; the
/// YouTube profile can't be a template.
fn check_templates(sections: &[RawSection], report: &mut Report) {
    let mut defined: HashSet<&str> = HashSet::new();
    for (index, section) in sections.iter().enumerate() {
        let mut own = None;
        for arg in section.own() {
            if let Some(name) = arg.strip_prefix("--import=") {
                if !defined.contains(name) {
                    report.push(Issue::error("template", arg).at(index));
                }
            } else if let Some(name) = arg.strip_prefix("--template=") {
                if own.is_some() || defined.contains(name) {
                    report.push(Issue::error("template", arg).at(index));
                }
                own = Some(name);
            }
        }
        if let Some(name) = own {
            if section.has_ws_profile() {
                report.push(Issue::error("wsMarker", WS_PROFILE).at(index));
            }
            defined.insert(name);
        }
    }
}

/// The blob definitions in their load order: explicit ones as written, with
/// the names taken from the blobs.lua table and the blobs converted from inline
/// Lua at the place blobs.lua was loaded (at the front without it) — the layout
/// gen_strategies.py gives the built-in strategies. Every blob a desync
/// function names must be defined.
fn resolve_blobs(
    c: &Collected,
    table: &BTreeMap<String, String>,
    report: &mut Report,
) -> Vec<String> {
    let mut defined: HashSet<&str> = c
        .blobs
        .iter()
        .filter_map(|slot| match slot {
            BlobSlot::Explicit(arg) => Some(blob_arg_name(arg)),
            BlobSlot::Table => None,
        })
        .chain(c.inline.iter().map(|arg| blob_arg_name(arg)))
        .collect();
    // Any item of any desync argument may name a table blob, as in
    // gen_strategies.py::blob_refs.
    let mut from_table: Vec<String> = Vec::new();
    for (_, value) in desync_values(&c.sections) {
        let Some((_, params)) = value.split_once(':') else {
            continue;
        };
        for part in params.split(':') {
            let Some((_, val)) = part.split_once('=') else {
                continue;
            };
            for item in val.split(',') {
                if defined.contains(item) {
                    continue;
                }
                if let Some((name, file)) = table.get_key_value(item) {
                    defined.insert(name.as_str());
                    from_table.push(format!("--blob={name}:@%BIN%{file}"));
                    report.add_bin(file);
                }
            }
        }
    }
    let explicit = || {
        c.blobs.iter().map_while(|slot| match slot {
            BlobSlot::Explicit(arg) => Some(arg.clone()),
            BlobSlot::Table => None,
        })
    };
    let before: Vec<String> = explicit().collect();
    let after: Vec<String> = c
        .blobs
        .iter()
        .skip(before.len() + 1)
        .filter_map(|slot| match slot {
            BlobSlot::Explicit(arg) => Some(arg.clone()),
            BlobSlot::Table => None,
        })
        .collect();
    let has_table = before.len() < c.blobs.len();
    let resolved = from_table.into_iter().chain(c.inline.iter().cloned());
    let ordered: Vec<String> = if has_table {
        before.into_iter().chain(resolved).chain(after).collect()
    } else {
        resolved.chain(before).collect()
    };

    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut out = Vec::with_capacity(ordered.len());
    for arg in ordered {
        let name = blob_arg_name(&arg).to_string();
        match by_name.get(&name) {
            Some(known) if *known == arg => {}
            Some(_) => report.push(Issue::error("blobDup", &name)),
            None => {
                by_name.insert(name, arg.clone());
                out.push(arg);
            }
        }
    }
    for (index, value) in desync_values(&c.sections) {
        for name in winws2::desync_blob_refs(value) {
            if !by_name.contains_key(name) && !winws2::reserved_blob(name) {
                report.push(Issue::error("blobUnknown", name).at(index));
            }
        }
    }
    out
}

/// The bundled scripts to load, in their fixed order: the ones named in the
/// text plus the ones its desync functions (and the YouTube profile) need.
fn required_scripts(c: &Collected) -> Vec<&'static str> {
    let mut need: HashSet<&str> = c.scripts.iter().copied().collect();
    for (_, value) in desync_values(&c.sections) {
        let func = value.split(':').next().unwrap_or(value);
        if let Some(script) = winws2::desync_script(func) {
            need.insert(script);
        }
    }
    if c.sections.iter().any(RawSection::has_ws_profile) {
        need.insert(LUA_ANTIDPI);
    }
    if !need.is_empty() {
        need.insert(LUA_LIB);
    }
    LUA_FILES
        .iter()
        .copied()
        .filter(|file| need.contains(file))
        .collect()
}

/// Whether a profile, directly or through the templates it imports, has one of
/// the options.
fn profile_has(
    sections: &[RawSection],
    index: usize,
    flags: &[&str],
    seen: &mut HashSet<usize>,
) -> bool {
    if !seen.insert(index) {
        return false;
    }
    let own = sections[index].own();
    own.iter().any(|arg| flags.contains(&flag_of(arg)))
        || own
            .iter()
            .filter_map(|arg| arg.strip_prefix("--import="))
            .any(|name| {
                sections
                    .iter()
                    .position(|section| section.template() == Some(name))
                    .is_some_and(|template| profile_has(sections, template, flags, seen))
            })
}

fn warn_profiles(sections: &[RawSection], report: &mut Report) {
    let profiles: Vec<usize> = (0..sections.len())
        .filter(|&i| sections[i].template().is_none() && !sections[i].own().is_empty())
        .collect();
    let last = profiles.last().copied();
    for &index in &profiles {
        // A profile without a protocol filter takes every intercepted packet,
        // so the profiles below it never see traffic.
        let filters = ["--filter-tcp", "--filter-udp", "--filter-l7"];
        if Some(index) != last && !profile_has(sections, index, &filters, &mut HashSet::new()) {
            report.push(Issue::warn("noFilter").at(index));
        }
        if !profile_has(sections, index, &["--lua-desync"], &mut HashSet::new()) {
            report.push(Issue::warn("noDesync").at(index));
        }
    }
}

/// Union of one protocol's section filters. Err(section) when a section uses
/// `*` or a negation: the interception set can't be inferred from it.
fn derive_wf(
    sections: &[RawSection],
    flag: &str,
    ws_port: Option<&str>,
) -> Result<Vec<String>, usize> {
    let mut ports = Vec::new();
    for (index, section) in sections.iter().enumerate() {
        if let Some(port) = ws_port.filter(|_| section.has_ws_profile()) {
            push_ports(&mut ports, port);
        }
        for arg in section.own() {
            let Some(value) = value_of(arg, flag) else {
                continue;
            };
            if value
                .split(',')
                .any(|item| item == "*" || item.starts_with('~'))
            {
                return Err(index);
            }
            push_ports(&mut ports, value);
        }
    }
    Ok(ports)
}

/// The interception options: explicit ports (a section with `*` needs them)
/// followed by the ports the filters imply.
fn interception(c: &Collected, report: &mut Report) -> Vec<String> {
    let derived_tcp = derive_wf(&c.sections, "--filter-tcp", Some(WS_PROFILE_TCP_PORT));
    let derived_udp = derive_wf(&c.sections, "--filter-udp", None);
    let mut out = Vec::with_capacity(2);
    for (flag, explicit, derived) in [
        ("--wf-tcp-out", &c.wf_tcp, &derived_tcp),
        ("--wf-udp-out", &c.wf_udp, &derived_udp),
    ] {
        let derived_ports: &[String] = match derived {
            Ok(ports) => ports,
            Err(index) => {
                if explicit.is_empty() {
                    report.push(Issue::error("wfNeeded", "").at(*index));
                }
                &[]
            }
        };
        let extra: Vec<String> = explicit
            .iter()
            .filter(|port| !derived_ports.contains(port))
            .cloned()
            .collect();
        if !extra.is_empty() {
            report.wf_extra.push(format!("{flag}={}", extra.join(",")));
        }
        let mut ports = explicit.clone();
        for port in derived_ports {
            push_ports(&mut ports, port);
        }
        if !ports.is_empty() {
            out.push(format!("{flag}={}", ports.join(",")));
        }
    }
    if out.is_empty() {
        report.push(Issue::error("wfNeeded", ""));
    }
    out
}

/// Check a custom strategy and build its final winws2 arguments (before
/// placeholder substitution).
pub(super) fn check_tokens(tokens: &[String], ctx: &CheckContext<'_>) -> Report {
    let mut report = Report::default();
    if tokens.is_empty() {
        report.push(Issue::error("empty", ""));
        return report;
    }
    let c = collect(tokens, &mut report);
    for (index, section) in c.sections.iter().enumerate() {
        if section.tokens == 0 {
            report.push(Issue::error("emptySection", "").at(index));
        }
    }
    check_templates(&c.sections, &mut report);
    if c.sections.iter().any(RawSection::has_ws_profile) && !c.ws_options {
        report.push(Issue::error("wsMarker", WS_PROFILE));
    }
    let blobs = resolve_blobs(&c, ctx.blobs, &mut report);
    for name in report.bins.clone() {
        if !(ctx.bin_exists)(&name) {
            report.push(Issue::error("binMissing", &name));
        }
    }
    warn_profiles(&c.sections, &mut report);
    let wf = interception(&c, &mut report);
    if report.first_error().is_some() {
        return report;
    }

    // Global options open the first profile in the order Flowseal and the
    // built-in strategies use: YouTube options, engine settings, blobs,
    // scripts. A section that held nothing but global options merges into it:
    // left empty, it would become a profile that takes every packet.
    let mut head: Vec<String> = Vec::new();
    if c.ws_options {
        head.push(WS_OPTIONS.to_string());
    }
    head.extend(c.globals.iter().cloned());
    head.extend(blobs);
    head.extend(
        required_scripts(&c)
            .into_iter()
            .map(|script| format!("--lua-init=@%LUA%{script}")),
    );
    let mut sections: Vec<Vec<String>> = c
        .sections
        .into_iter()
        .map(|section| section.args)
        .filter(|args| !args.is_empty())
        .collect();
    let Some(first) = sections.first_mut() else {
        report.push(Issue::error("empty", ""));
        return report;
    };
    head.append(first);
    *first = head;

    let mut args = wf;
    for (index, section) in sections.iter().enumerate() {
        if index > 0 {
            args.push("--new".to_string());
        }
        args.extend(section.iter().cloned());
    }
    if args.len() > MAX_STRATEGY_ARGS {
        report.push(Issue::error("tooLong", ""));
        return report;
    }
    report.ok = true;
    report.sections = sections;
    report.args = args;
    report
}

/// Check text typed or imported in the editor.
pub(super) fn check_text(text: &str, ctx: &CheckContext<'_>) -> Report {
    if text.len() > MAX_CUSTOM_TEXT_BYTES {
        let mut report = Report::default();
        report.push(Issue::error("tooLong", ""));
        return report;
    }
    match parse_input(text) {
        Ok((tokens, meta)) => {
            let mut report = check_tokens(&tokens, ctx);
            report.meta = meta;
            report
        }
        Err(issue) => {
            let mut report = Report::default();
            report.push(issue);
            report
        }
    }
}

// ── Names, ids and storage ─────────────────────────────────────────────

pub(super) fn is_custom_id(id: &str) -> bool {
    id.strip_prefix(CUSTOM_ID_PREFIX)
        .is_some_and(|rest| hex_digits(rest, 16))
}

/// Trim, collapse whitespace and drop control characters.
pub(super) fn normalize_name(raw: &str) -> Result<String, &'static str> {
    let name = collapse(raw);
    if name.is_empty() {
        Err("nameEmpty")
    } else if name.chars().count() > MAX_CUSTOM_NAME_CHARS {
        Err("nameLong")
    } else {
        Ok(name)
    }
}

pub(super) fn normalize_desc(raw: &str) -> Result<String, &'static str> {
    let desc = collapse(raw);
    if desc.chars().count() > MAX_CUSTOM_DESC_CHARS {
        Err("descLong")
    } else {
        Ok(desc)
    }
}

fn collapse(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn new_id(existing: &[CustomStrategy]) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    // Truncation is intended: only the low bits seed the id.
    let mut seed = (nanos as u64) ^ u64::from(std::process::id()).rotate_left(32);
    loop {
        let id = format!("{CUSTOM_ID_PREFIX}{:08x}", seed as u32);
        if !existing.iter().any(|item| item.id == id) {
            return id;
        }
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
    }
}

fn store_path(dpi_data: &Path) -> PathBuf {
    dpi_data.join(CUSTOM_STORE_FILE)
}

/// Keep only well-formed entries: the file is user-writable, and a manual
/// edit must neither crash listing nor smuggle in more than the limit. The
/// arguments themselves are checked on every use, not here.
fn sanitize_store(store: CustomStore) -> CustomStore {
    let mut items: Vec<CustomStrategy> = Vec::new();
    for item in store.items {
        if items.len() >= MAX_CUSTOM_STRATEGIES {
            break;
        }
        let (Ok(name), Ok(desc)) = (normalize_name(&item.name), normalize_desc(&item.desc)) else {
            continue;
        };
        if !is_custom_id(&item.id)
            || item.args.len() > MAX_STRATEGY_ARGS
            || item.args.iter().any(|arg| arg.len() > MAX_STRATEGY_ARG_LEN)
            || items.iter().any(|known| known.id == item.id)
        {
            continue;
        }
        items.push(CustomStrategy { name, desc, ..item });
    }
    CustomStore { items }
}

/// Read the store. A corrupt file is moved aside (not overwritten by the next
/// save) and an empty store is returned, so the bypass keeps working.
pub(super) fn load_store(dpi_data: &Path) -> CustomStore {
    let path = store_path(dpi_data);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return CustomStore::default(),
    };
    match serde_json::from_str::<CustomStore>(&raw) {
        Ok(store) => sanitize_store(store),
        Err(error) => {
            eprintln!("DPI custom strategies unreadable, moved aside: {error}");
            let _ = std::fs::rename(&path, path.with_extension("json.bad"));
            CustomStore::default()
        }
    }
}

pub(super) fn save_store(dpi_data: &Path, items: &[CustomStrategy]) -> Result<(), String> {
    #[derive(Serialize)]
    struct Stored<'a> {
        version: u32,
        items: &'a [CustomStrategy],
    }
    std::fs::create_dir_all(dpi_data).map_err(|e| format!("mkdir dpi data: {e}"))?;
    let raw = serde_json::to_string_pretty(&Stored {
        version: CUSTOM_STORE_VERSION,
        items,
    })
    .map_err(|e| format!("serialize custom strategies: {e}"))?;
    crate::atomic_file::write_replace(
        &store_path(dpi_data),
        &format!("{raw}\n"),
        "custom strategies",
    )
}

/// One custom strategy as the UI lists it: the built-in shape plus `custom`.
#[derive(Serialize)]
pub(super) struct ListItem<'a> {
    pub(super) id: &'a str,
    pub(super) name: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    pub(super) desc: &'a str,
    pub(super) experimental: bool,
    pub(super) custom: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) base: Option<&'a str>,
    pub(super) args: &'a [String],
    // First blocking problem, if the strategy can't start as stored (for
    // example, it was made for the zapret1 engine, or a payload file left the
    // channel set).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) problem: Option<&'static str>,
}

pub(super) fn list_item(item: &CustomStrategy) -> ListItem<'_> {
    // Stored arguments are canonical: their blobs are already explicit, so the
    // blobs.lua table isn't needed to tell whether the item can start.
    let no_table = BTreeMap::new();
    let report = check_tokens(
        &item.args,
        &CheckContext {
            bin_exists: &|_| true,
            blobs: &no_table,
        },
    );
    ListItem {
        id: &item.id,
        name: &item.name,
        desc: &item.desc,
        experimental: item.experimental,
        custom: true,
        base: item.base.as_deref(),
        args: &item.args,
        problem: report.first_error().map(|issue| issue.code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUILTIN: &str = include_str!("../../dpi/strategies.json");
    const BLOB_TABLE: &str = include_str!("../../dpi/blobs.json");
    // A strategy saved by an earlier Ninety for the zapret1 engine.
    const LEGACY_ZAPRET1: &str = include_str!("custom_legacy_zapret1.json");

    fn table() -> BTreeMap<String, String> {
        winws2::parse_blob_table(BLOB_TABLE).unwrap()
    }

    fn check_with(text: &str, bins: &dyn Fn(&str) -> bool) -> Report {
        let blobs = table();
        check_text(
            text,
            &CheckContext {
                bin_exists: bins,
                blobs: &blobs,
            },
        )
    }

    fn check(text: &str) -> Report {
        check_with(text, &|_| true)
    }

    fn tokens_check(args: &[String]) -> Report {
        let blobs = table();
        check_tokens(
            args,
            &CheckContext {
                bin_exists: &|_| true,
                blobs: &blobs,
            },
        )
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn every_builtin_strategy_is_already_canonical() {
        let set: Vec<serde_json::Value> = serde_json::from_str(BUILTIN).unwrap();
        assert!(set.len() >= 20);
        for strategy in &set {
            let id = strategy["id"].as_str().unwrap();
            let args: Vec<String> = serde_json::from_value(strategy["args"].clone()).unwrap();
            let report = tokens_check(&args);
            assert!(report.ok, "{id}: {:?}", report.issues);
            assert!(report.issues.is_empty(), "{id}: {:?}", report.issues);
            assert_eq!(report.args, args, "{id}");
            // The stored form re-checks to the same profiles.
            let again = tokens_check(&report.stored_args());
            assert!(again.ok, "{id}: {:?}", again.issues);
            assert_eq!(again.sections, report.sections, "{id}");
        }
    }

    // The editor shows one argument per line and quotes a value with spaces
    // (argLine in dpi-view.js), the way a .bat line writes --name="Domain Quic".
    fn editor_line(arg: &str) -> String {
        match arg.split_once('=') {
            Some((key, value)) if value.contains(' ') => format!("{key}=\"{value}\""),
            _ => arg.to_string(),
        }
    }

    #[test]
    fn builtin_strategies_survive_the_editor_text() {
        let set: Vec<serde_json::Value> = serde_json::from_str(BUILTIN).unwrap();
        let mut spaced = 0;
        for strategy in &set {
            let id = strategy["id"].as_str().unwrap();
            let args: Vec<String> = serde_json::from_value(strategy["args"].clone()).unwrap();
            spaced += args.iter().filter(|arg| arg.contains(' ')).count();
            let lines: Vec<String> = args.iter().map(String::as_str).map(editor_line).collect();
            let report = check(&lines.join("\n"));
            assert!(report.ok, "{id}: {:?}", report.issues);
            assert_eq!(report.args, args, "{id}");
        }
        // Profile names with spaces are what this guards; the set must have some.
        assert!(spaced > 0);
    }

    #[test]
    fn flowseal_bat_file_is_translated() {
        let text = r#"@echo off
chcp 65001 > nul
:: 65001 - UTF-8
set "LUA=%~dp0lua\"
start "zapret: %~n0" /min "%BIN%winws2.exe" --wf-tcp-out=80,443,%GameFilterTCP% --wf-udp-out=443,%GameFilterUDP% %YoutubeWSOptions% ^
--blob=zero4:0x00000000 ^

--lua-init=@"%LUA%blobs.lua" ^
--lua-init=@"%LUA%zapret-lib.lua" ^
--lua-init=@"%LUA%zapret-antidpi.lua" ^
--lua-init="zero256=string.rep(string.char(0),2)" ^

--template=i ^
--ipset-exclude="%LISTS%ipset-exclude.txt" --ipset-exclude="%LISTS%ipset-exclude-user.txt" ^
--new ^
%YoutubeWSProfile% ^
--name="Domain Quic" ^
--filter-udp=443 ^
--hostlist="%LISTS%list-general.txt" ^
--import=i ^
--payload=quic_initial ^
--lua-desync=fake:blob=quic_google:repeats=6 ^
--new ^
--name="Domain TLS" --filter-tcp=80,443 --hostlist="%LISTS%list-general.txt" ^
--payload=tls_client_hello,http_req ^
--lua-desync=fake:blob=zero4:repeats=2 --lua-desync=multisplit:pos=1:seqovl=568:seqovl_pattern=tls_4pda ^
--lua-desync=fake:blob=zero256 ^
--new ^
--name="GameFilter TCP" --filter-tcp=%GameFilterTCP% --ipset="%LISTS%ipset-all.txt" --import=i ^
--out-range=-n3 --payload=all --lua-desync=multisplit:pos=1:payload=all
"#;
        let report = check(text);
        assert!(report.ok, "{:?}", report.issues);
        assert!(report.issues.is_empty(), "{:?}", report.issues);
        let expected = strings(&[
            "--wf-tcp-out=80,443,%GameFilterTCP%",
            "--wf-udp-out=443,%GameFilterUDP%",
            "%YoutubeWSOptions%",
            "--blob=zero4:0x00000000",
            "--blob=quic_google:@%BIN%quic_initial_www_google_com.bin",
            "--blob=tls_4pda:@%BIN%tls_clienthello_4pda_to.bin",
            "--blob=zero256:0x0000",
            "--lua-init=@%LUA%zapret-lib.lua",
            "--lua-init=@%LUA%zapret-antidpi.lua",
            "--template=i",
            "--ipset-exclude=%LISTS%ipset-exclude.txt",
            "--ipset-exclude=%LISTS%ipset-exclude-user.txt",
        ]);
        assert_eq!(report.args[..expected.len()], expected[..]);
        assert_eq!(report.sections.len(), 4);
        assert_eq!(report.sections[1][0], WS_PROFILE);
        assert_eq!(report.sections[1][1], "--name=Domain Quic");
        assert!(report
            .bins
            .contains(&"tls_clienthello_4pda_to.bin".to_string()));
    }

    #[test]
    fn zapret1_strategies_are_recognised_as_legacy() {
        let report = check(LEGACY_ZAPRET1);
        assert!(!report.ok);
        assert_eq!(report.first_error().map(|i| i.code), Some("legacy"));
        // One message for the whole line, not one per option.
        assert_eq!(
            report.issues.iter().filter(|i| i.code == "legacy").count(),
            1
        );
        let report =
            check("start \"zapret\" /min \"%BIN%winws.exe\" --wf-tcp=443 --filter-tcp=443");
        assert_eq!(report.first_error().map(|i| i.code), Some("legacy"));
        let report = check("--filter-tcp=443 --dpi-desync fake --new --filter-udp=443");
        assert_eq!(report.first_error().map(|i| i.code), Some("legacy"));
        assert!(report.issues.iter().all(|i| i.code != "stray"));
    }

    #[test]
    fn scripts_and_interception_are_added() {
        let report = check("--filter-tcp=443 --lua-desync=multisplit:pos=1");
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(
            report.args,
            strings(&[
                "--wf-tcp-out=443",
                "--lua-init=@%LUA%zapret-lib.lua",
                "--lua-init=@%LUA%zapret-antidpi.lua",
                "--filter-tcp=443",
                "--lua-desync=multisplit:pos=1",
            ])
        );
        let report = check(
            "--filter-udp=443 --lua-desync=quic_upgrade --new --filter-tcp=80 --lua-desync=pass",
        );
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(report.args[0], "--wf-tcp-out=80");
        assert_eq!(report.args[1], "--wf-udp-out=443");
        assert_eq!(report.args[2], "--lua-init=@%LUA%zapret-lib.lua");
        assert_eq!(report.args[3], "--lua-init=@%LUA%quic-upgrade.lua");
    }

    #[test]
    fn interception_is_assembled_from_section_filters() {
        let report = check(
            "--filter-tcp=443 --lua-desync=fake:blob=fake_default_tls\n--new\n--filter-udp=50000-50100 --lua-desync=fake:blob=fake_default_quic",
        );
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(report.args[0], "--wf-tcp-out=443");
        assert_eq!(report.args[1], "--wf-udp-out=50000-50100");
        // A custom section on a new port is added to an explicit interception list.
        let report = check("--wf-tcp-out=80 --filter-tcp=443,5222 --lua-desync=multisplit");
        assert_eq!(report.args[0], "--wf-tcp-out=80,443,5222");
        assert_eq!(report.wf_extra, vec!["--wf-tcp-out=80"]);
        assert_eq!(report.stored_args()[0], "--wf-tcp-out=80");
        // The YouTube profile filters TLS on 443.
        let report = check(
            "%YoutubeWSOptions% %YoutubeWSProfile% --new --filter-udp=443 --lua-desync=fake:blob=fake_default_quic",
        );
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(report.args[0], "--wf-tcp-out=443");
        assert!(report
            .args
            .contains(&"--lua-init=@%LUA%zapret-antidpi.lua".to_string()));
    }

    #[test]
    fn filterless_section_needs_interception_and_warns_when_not_last() {
        let report = check("--lua-desync=multisplit");
        assert_eq!(report.first_error().map(|i| i.code), Some("wfNeeded"));
        let report =
            check("--lua-desync=multisplit\n--new\n--filter-tcp=443 --lua-desync=multisplit");
        assert!(report.ok, "{:?}", report.issues);
        assert!(report
            .issues
            .iter()
            .any(|i| i.code == "noFilter" && i.section == Some(0)));
        let report = check("--filter-tcp=443 --name=x");
        assert!(report.ok, "{:?}", report.issues);
        assert!(report.issues.iter().any(|i| i.code == "noDesync"));
    }

    #[test]
    fn global_only_section_merges_into_the_first_profile() {
        let report = check("--blob=x:0x0a0b --new --filter-tcp=443 --lua-desync=fake:blob=x");
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(report.sections.len(), 1);
        assert_eq!(report.sections[0][0], "--blob=x:0x0a0b");
        assert!(!report.args.iter().any(|arg| arg == "--new"));
    }

    #[test]
    fn blobs_resolve_from_table_inline_and_files() {
        let report = check(
            "--lua-init=@%LUA%blobs.lua --lua-init=\"pad=string.rep(string.char(255),3)\" --blob=own:@bin\\stun.bin --filter-tcp=443 --lua-desync=fake:blob=tls_google --lua-desync=fake:blob=pad --lua-desync=fake:blob=own",
        );
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(
            report.sections[0][..3],
            strings(&[
                "--blob=tls_google:@%BIN%tls_clienthello_www_google_com.bin",
                "--blob=pad:0xffffff",
                "--blob=own:@%BIN%stun.bin",
            ])[..]
        );
        let report = check("--filter-tcp=443 --lua-desync=fake:blob=nope");
        assert_eq!(report.first_error().map(|i| i.code), Some("blobUnknown"));
        let report = check("--blob=a:0x00 --blob=a:0x01 --filter-tcp=443 --lua-desync=fake:blob=a");
        assert_eq!(report.first_error().map(|i| i.code), Some("blobDup"));
        let report = check("--blob=a:0x00 --blob=a:0x00 --filter-tcp=443 --lua-desync=fake:blob=a");
        assert!(report.ok, "{:?}", report.issues);
    }

    #[test]
    fn templates_are_checked() {
        let report = check(
            "--template=h --hostlist-exclude=%LISTS%list-exclude.txt --new --filter-tcp=443 --import=h --lua-desync=multisplit",
        );
        assert!(report.ok, "{:?}", report.issues);
        let report =
            check("--filter-tcp=443 --import=h --lua-desync=multisplit --new --template=h");
        let issue = report.first_error().unwrap();
        assert_eq!((issue.code, issue.section), ("template", Some(0)));
        let report =
            check("--template=h --new --template=h --new --filter-tcp=443 --lua-desync=multisplit");
        assert_eq!(report.first_error().map(|i| i.code), Some("template"));
    }

    #[test]
    fn youtube_markers_are_checked() {
        for text in [
            "%YoutubeWSProfile% --filter-tcp=443 --lua-desync=multisplit",
            "%YoutubeWSOptions% --filter-tcp=443 %YoutubeWSProfile% --lua-desync=multisplit",
            "%YoutubeWSOptions% %YoutubeWSOptions% --filter-tcp=443 --lua-desync=multisplit",
            "%YoutubeWSOptions% %YoutubeWSActions% --filter-tcp=443 --lua-desync=multisplit",
            "%YoutubeWSOptions% %YoutubeWSProfile% --template=t --new --filter-tcp=443 --lua-desync=multisplit",
        ] {
            let report = check(text);
            assert_eq!(
                report.first_error().map(|i| i.code),
                Some("wsMarker"),
                "{text}: {:?}",
                report.issues
            );
        }
    }

    #[test]
    fn issues_point_at_their_section() {
        let report = check(
            "--filter-tcp=443 --lua-desync=multisplit\n--new\n--filter-tcp=80 --lua-desync=bogus",
        );
        let issue = report.first_error().unwrap();
        assert_eq!((issue.code, issue.section), ("desyncFunc", Some(1)));
        let report = check(
            "--filter-tcp=443 --lua-desync=multisplit --new --new --filter-tcp=80 --lua-desync=multisplit",
        );
        let issue = report.first_error().unwrap();
        assert_eq!((issue.code, issue.section), ("emptySection", Some(1)));
    }

    #[test]
    fn json_args_array_and_strategy_set_are_accepted() {
        let report = check(r#"["--filter-udp=443", "--lua-desync=fake:blob=quic_google"]"#);
        assert!(report.ok, "{:?}", report.issues);
        assert!(report.meta.is_none());
        let report =
            check(r#"[{"name": "A", "args": ["--filter-tcp=443", "--lua-desync=multisplit"]}]"#);
        assert!(report.ok, "{:?}", report.issues);
        assert_eq!(report.meta.unwrap().name.as_deref(), Some("A"));
        let report = check(r#"{"name": "broken""#);
        assert_eq!(report.first_error().map(|i| i.code), Some("json"));
    }

    #[test]
    fn dangerous_and_unknown_options_are_rejected() {
        for (text, code) in [
            ("--filter-tcp=443 --debug=@C:\\Windows\\x.txt", "managed"),
            ("--filter-tcp=443 --wf-raw=@C:\\x", "managed"),
            ("--filter-tcp=443 --hostlist-auto=C:\\x.txt", "managed"),
            ("--filter-tcp=443 --hostlist-auto-udp-out=0", "managed"),
            ("--filter-tcp=443 --pidfile=C:\\x", "managed"),
            ("--filter-tcp=443 --frobnicate=1", "unknown"),
            ("@C:\\config.txt", "stray"),
            ("--filter-tcp=443 --hostlist=C:\\Windows\\win.ini", "list"),
            ("--filter-tcp=443 --lua-desync=luaexec:code=x", "luaUnsafe"),
            ("--filter-tcp=443 --lua-desync=orchestrate", "luaUnsafe"),
            ("--filter-tcp=443 --lua-desync=fake:fool=x", "luaUnsafe"),
            ("--filter-tcp=443 --lua-desync=fake:ipfrag=x", "luaUnsafe"),
            ("--filter-tcp=443 --lua-desync=nonsense", "desyncFunc"),
            ("--filter-tcp=443 --lua-desync=fake:bogus=1", "desyncArg"),
            ("--filter-tcp=443 --lua-desync=fake:blob=a;b", "value"),
            ("--filter-tcp=443 --lua-init=@C:\\x.lua", "luaFile"),
            ("--filter-tcp=443 --lua-init=@%LUA%evil.lua", "luaFile"),
            ("--filter-tcp=443 --lua-init=@..\\..\\x.lua", "luaFile"),
            ("--filter-tcp=443 --lua-init=os.execute(\"x\")", "luaInline"),
            (
                "--filter-tcp=443 --lua-init=x=string.rep(string.char(300),2)",
                "luaInline",
            ),
            ("--filter-tcp=443 --blob=x:@C:\\Windows\\x.bin", "path"),
            ("--filter-tcp=443 --blob=x:@..\\..\\x.bin", "path"),
            ("--filter-tcp=443 --blob=x:@%LISTS%x.bin", "path"),
            ("--filter-tcp=443 --blob=fake_default_tls:0x00", "value"),
            ("--filter-tcp=443 --blob=x:0x0a0", "value"),
            ("--filter-tcp=443 --payload=nonsense", "value"),
            ("--filter-tcp=443 --out-range=x2", "value"),
            ("--filter-tcp=443 --name", "noValue"),
            ("--filter-tcp=443 --lua-desync=\"fake", "quote"),
        ] {
            let report = check(text);
            assert!(!report.ok, "{text} must be rejected");
            assert_eq!(
                report.first_error().map(|i| i.code),
                Some(code),
                "{text}: {:?}",
                report.issues
            );
            assert!(report.args.is_empty());
        }
    }

    #[test]
    fn missing_payload_is_reported() {
        let report = check_with(
            "--blob=x:@nope.bin --filter-tcp=443 --lua-desync=fake:blob=x",
            &|_| false,
        );
        assert_eq!(report.first_error().map(|i| i.code), Some("binMissing"));
    }

    #[test]
    fn tokenizer_understands_cmd_escapes() {
        assert_eq!(
            tokenize("--name=a^&b ^\n--new").unwrap(),
            strings(&["--name=a&b", "--new"])
        );
        assert_eq!(
            tokenize("rem comment\n--name='x y'").unwrap(),
            strings(&["--name=x y"])
        );
    }

    #[test]
    fn script_constants_name_bundled_files() {
        for script in [LUA_LIB, LUA_ANTIDPI] {
            assert!(LUA_FILES.contains(&script), "{script}");
        }
    }

    #[test]
    fn domains_and_ips_validate() {
        assert!(domain("xn--80aswg.xn--p1ai"));
        assert!(domain("max.ru"));
        assert!(!domain("localhost"));
        assert!(!domain("-bad.ru"));
        assert!(ips("1.2.3.0/24,2001:db8::/32"));
        assert!(!ips("1.2.3.0/33"));
        assert!(!ips("1.2.3"));
    }

    #[test]
    fn names_and_ids() {
        assert_eq!(
            normalize_name("  Мой   обход \n"),
            Ok("Мой обход".to_string())
        );
        assert_eq!(normalize_name("   "), Err("nameEmpty"));
        assert_eq!(normalize_name(&"я".repeat(41)), Err("nameLong"));
        assert_eq!(normalize_desc(&"d".repeat(301)), Err("descLong"));
        let id = new_id(&[]);
        assert!(is_custom_id(&id), "{id}");
        assert!(!is_custom_id("alt11"));
        assert!(!is_custom_id("custom-../x"));
    }

    #[test]
    fn store_is_sanitized_and_capped() {
        let item = |id: &str| CustomStrategy {
            id: id.to_string(),
            name: "n".to_string(),
            desc: String::new(),
            experimental: false,
            base: None,
            args: strings(&["--filter-tcp=443", "--lua-desync=multisplit"]),
        };
        let store = sanitize_store(CustomStore {
            items: vec![
                item("custom-1"),
                item("custom-1"),
                item("bad-id"),
                item("custom-2"),
                item("custom-3"),
                item("custom-4"),
            ],
        });
        let ids: Vec<&str> = store.items.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["custom-1", "custom-2", "custom-3"]);
    }

    #[test]
    fn legacy_store_items_are_listed_with_a_problem() {
        let original: serde_json::Value = serde_json::from_str(LEGACY_ZAPRET1).unwrap();
        let item = CustomStrategy {
            id: "custom-1".to_string(),
            name: "old".to_string(),
            desc: String::new(),
            experimental: false,
            base: None,
            args: serde_json::from_value(original["args"].clone()).unwrap(),
        };
        assert_eq!(list_item(&item).problem, Some("legacy"));
    }
}

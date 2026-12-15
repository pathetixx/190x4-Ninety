#!/usr/bin/env python3
# Flowseal zapret 2.x .bat strategies → strategies.json + youtube-ws.json for
# Ninety (DPI bypass on the zapret2 engine, winws2.exe).
#
# Each general*.bat starts one winws2.exe with a long command: global options,
# Lua init, profile templates (--template/--import) and profiles separated by
# --new, glued with ^ line continuations. The arguments are extracted into an
# array; the placeholders %BIN%/%LISTS%/%LUA%/%GameFilterTCP%/%GameFilterUDP%
# and the YouTube WS markers are kept — Rust substitutes them at launch.
#
# Lua is code running inside the elevated winws2, so the channel never carries
# Lua. Strategies may only load the reviewed scripts bundled with the app
# (src-tauri/dpi/lua) and call reviewed desync functions defined there:
#   - lua/blobs.lua (loads .bin files from the working directory) is replaced
#     with explicit --blob=name:@%BIN%file.bin for the blobs a strategy uses;
#   - the one known inline initializer, NAME=string.rep(string.char(N),K), is
#     turned into an equivalent --blob=NAME:0x<hex>; any other inline Lua fails.
#
# The YouTube WS modes (googlevideo window-size trick) live in service.bat;
# they are extracted into youtube-ws.json next to strategies.json.
#
# Usage (CI channel build or a manual refresh of the bundled set):
#   python3 gen_strategies.py <flowseal-release-dir> src-tauri/dpi/strategies.json
import glob
import json
import os
import re
import sys

# Windows GitHub runners may expose stdout/stderr as cp1252. Keep diagnostic
# output non-fatal there: unsupported Russian text is escaped, while JSON is
# still written explicitly as UTF-8.
for stream in (sys.stdout, sys.stderr):
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(errors="backslashreplace")

HERE = os.path.dirname(os.path.abspath(__file__))
LUA_DIR = os.path.join(HERE, "lua")

# User-facing descriptions (RU), written from what each 2.0 profile does.
DESC = {
    "general": "Базовый профиль: делит первый пакет и прячет начало за чужим заголовком. Работает у большинства.",
    "alt": "Несколько подменных пакетов перед настоящим, затем дробление. Для мягких блокировок.",
    "alt2": "Дробление со смещённым перекрытием. Чуть агрессивнее базового.",
    "alt3": "Подмена имени сайта на ya.ru с дроблением по имени. Для провайдеров, которые смотрят на адрес сайта.",
    "alt4": "Подменные пакеты с исправленной нумерацией и простым дроблением.",
    "alt5": "Пакет с данными ещё на этапе соединения плюс перемешивание частей. Для глубокой проверки трафика.",
    "alt6": "Дробление с перекрытием под заголовок google.com. Лёгкий вариант.",
    "alt7": "Дробление по нескольким точкам имени сайта с перекрытием. Средняя нагрузка.",
    "alt8": "Только подменные пакеты, без дробления. Быстрый и простой.",
    "alt9": "Подмена имени сайта на ozon.ru с порчей служебных полей.",
    "alt10": "Серия подменных пакетов без дробления. Для нестабильных провайдеров.",
    "alt11": "Подмена + дробление с длинным перекрытием. Один из самых стойких профилей.",
    "alt12": "Как ALT11, но с другим подменным пакетом. Для самых строгих сетей.",
    "alt13": "Подмена имени сайта на mail.ru с дроблением по имени.",
    "alt14": "Подменные пакеты со сдвигом нумерации и перемешиванием частей.",
    "fake_tls_auto": "Подменный заголовок, собранный под сайт, и перемешивание частей.",
    "fake_tls_auto_alt": "Подменный заголовок под сайт и дробление с подменой по точкам имени.",
    "fake_tls_auto_alt2": "Подменный заголовок под сайт с большим сдвигом нумерации.",
    "fake_tls_auto_alt3": "Подменный заголовок под сайт, пустые пакеты и дробление по трём точкам.",
    "fake_tls_auto_alt4": "Подменный заголовок под сайт с усиленным повтором.",
    "simple_fake": "Минимальный подменный пакет. Самый быстрый, но слабее всех.",
    "simple_fake_alt": "Простая подмена с исправленной нумерацией пакетов.",
    "simple_fake_alt2": "Простая подмена двумя разными пакетами.",
    "exp": "Экспериментальный профиль от Flowseal. В авто-подбор не входит: включайте вручную и проверяйте, что нужные сервисы открываются.",
}

# Strategies the auto-picker may recommend. Any new upstream strategy stays
# manual until it is reviewed and added here.
AUTO_PICK_IDS = {
    "general",
    *("alt" if i == 1 else f"alt{i}" for i in range(1, 15)),
    "fake_tls_auto",
    "fake_tls_auto_alt",
    "fake_tls_auto_alt2",
    "fake_tls_auto_alt3",
    "fake_tls_auto_alt4",
    "simple_fake",
    "simple_fake_alt",
    "simple_fake_alt2",
}

# ── Allowlist (mirror: src-tauri/src/dpi.rs::validate_strategy_arg) ─────────
# The channel signs this parser's output and Ninety hands it to an elevated
# winws2.exe. An unknown option could make winws2 write files, run code or
# enable debug output, so everything outside this reviewed surface fails closed.
MARKERS = {"%YoutubeWSOptions%", "%YoutubeWSProfile%", "%YoutubeWSActions%"}
LIST_VALUES = {
    "--hostlist": {
        "%LISTS%list-general.txt",
        "%LISTS%list-general-user.txt",
        "%LISTS%list-google.txt",
    },
    "--hostlist-exclude": {
        "%LISTS%list-exclude.txt",
        "%LISTS%list-exclude-user.txt",
    },
    "--ipset": {"%LISTS%ipset-all.txt"},
    "--ipset-exclude": {
        "%LISTS%ipset-exclude.txt",
        "%LISTS%ipset-exclude-user.txt",
    },
}
LUA_FILES = {
    "zapret-lib.lua",
    "zapret-antidpi.lua",
    "wssize-compensate.lua",
    "wssize-retry.lua",
    "quic-upgrade.lua",
}
# Reviewed desync functions. Deliberately absent: luaexec (runs Lua from an
# argument), orchestrate/desync_orchestrator_example (call functions by name),
# tls_client_hello_clone (writes a variable named by an argument) and the
# *debug helpers.
DESYNC_FUNCS = {
    "drop", "send", "pktmod", "pass",
    "http_domcase", "http_hostcase", "http_methodeol", "http_unixeol",
    "synack_split", "synack", "wsize", "wssize", "wssize_fixer", "syndata", "rst",
    "fake", "multisplit", "multidisorder", "multidisorder_legacy",
    "hostfakesplit", "fakedsplit", "fakeddisorder", "tcpseg", "oob",
    "udplen", "dht_dn", "quic_upgrade", "wssize_first_retry", "wssize_compensate",
}
# Reviewed desync arguments. Deliberately absent: fool and ipfrag (both name a
# Lua function to call), code.
DESYNC_KEYS = {
    "blob", "pattern", "pattern_offset", "seqovl", "seqovl_pattern",
    "pos", "dir", "payload", "repeats", "host", "midhost",
    "increment", "min", "max", "wsize", "scale",
    "nofake1", "nofake2", "nofake3", "nofake4", "optional", "nodrop",
    "disorder_after", "rstack", "urp", "badsum", "tls_mod",
    "ip_id", "ip_ttl", "ip6_ttl", "ip_autottl", "ip6_autottl",
    "tcp_seq", "tcp_ack", "tcp_ts", "tcp_ts_up", "tcp_md5",
    "tcp_flags_set", "tcp_flags_unset",
}
# Arguments whose value names a blob (a Lua variable) or is inline hex.
BLOB_REF_KEYS = {"blob", "pattern", "seqovl_pattern"}
# Global options the YouTube WS mode may add before the profiles.
WS_GLOBAL_FLAGS = {"--wf-tcp-empty", "--ipcache-hostname", "--ipcache-lifetime", "--lua-init", "--blob"}
L7_PROTOS = {
    "all", "known", "unknown", "http", "tls", "xmpp", "mtproto", "bt", "quic",
    "wireguard", "dht", "utp_bt", "discord", "stun", "dns", "dtls",
}
PAYLOAD_TYPES = {
    "all", "known", "unknown", "empty",
    "http_req", "http_reply", "tls_client_hello", "tls_server_hello",
    "xmpp_stream", "xmpp_starttls", "xmpp_proceed", "xmpp_features",
    "mtproto_initial", "bt_handshake", "quic_initial",
    "wireguard_initiation", "wireguard_response", "wireguard_cookie",
    "wireguard_keepalive", "dht", "utp_bt_handshake", "discord_ip_discovery",
    "stun", "dns_query", "dns_response", "dtls_client_hello", "dtls_server_hello",
}
SAFE_DOMAIN = re.compile(
    r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+"
    r"[A-Za-z]{2,63}\Z"
)
SAFE_BIN = re.compile(r"%BIN%[A-Za-z0-9._-]+\.bin\Z")
SAFE_HEX = re.compile(r"0x[0-9A-Fa-f]{2,4096}\Z")
BLOB_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}\Z")
PROFILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}\Z")
TEMPLATE_NAME = re.compile(r"[A-Za-z0-9_-]{1,32}\Z")
RANGE = re.compile(r"(?:a|x|[ndbsp]\d{1,10}(?:[-<](?:[ndbsp]\d{1,10})?)?|[-<][ndbsp]\d{1,10})\Z")
DESYNC_VALUE = re.compile(r"[A-Za-z0-9_.,+=-]{0,256}\Z")
DESYNC_KEY = re.compile(r"[a-z][a-z0-9_]{0,31}\Z")
FUNC_NAME = re.compile(r"[a-z_][a-z0-9_]{0,63}\Z")


def bounded_int(value, low, high):
    return value.isascii() and value.isdigit() and len(value) <= 10 and low <= int(value) <= high


def valid_ports(value, placeholder):
    for part in value.split(","):
        if part == placeholder or part == "*":
            continue
        m = re.fullmatch(r"(\d{1,5})(?:-(\d{1,5}))?", part)
        if not m:
            return False
        start = int(m.group(1))
        end = int(m.group(2) or start)
        if not (1 <= start <= end <= 65535):
            return False
    return True


def valid_wssize_fixer_arg(key, value):
    # Keep the new cutoff options local to the function that consumes them.
    if key == "dir":
        return value in {"in", "out", "any"}
    if key == "wsize":
        return bounded_int(value, 0, 65535)
    if key == "scale":
        return bounded_int(value, 0, 14)
    if key == "cutoff":
        return bool(re.fullmatch(r"[ax]|[ndbsp][0-9]{1,10}", value))
    if key == "forced_cutoff":
        return value == "no" or all(kind in PAYLOAD_TYPES for kind in value.split(","))
    return False


def valid_desync(value):
    func, _, params = value.partition(":")
    if not FUNC_NAME.fullmatch(func) or func not in DESYNC_FUNCS:
        return False
    if not params:
        return not value.endswith(":")
    parts = params.split(":")
    if len(parts) > 32:
        return False
    for part in parts:
        key, sep, val = part.partition("=")
        if not DESYNC_KEY.fullmatch(key) or not DESYNC_VALUE.fullmatch(val):
            return False
        if func == "wssize_fixer":
            if not valid_wssize_fixer_arg(key, val):
                return False
        elif key not in DESYNC_KEYS:
            return False
        if key in BLOB_REF_KEYS and sep and not (BLOB_NAME.fullmatch(val) or SAFE_HEX.fullmatch(val)):
            return False
    return True


def valid_blob(value):
    name, sep, source = value.partition(":")
    # fake_default_* are built into winws2; redefining one fails at startup.
    if not sep or not BLOB_NAME.fullmatch(name) or name.startswith("fake_default_"):
        return False
    if source.startswith("@"):
        return bool(SAFE_BIN.fullmatch(source[1:]))
    return bool(SAFE_HEX.fullmatch(source))


def validate_arg(arg, stem):
    # Returns the violation text or None. Doesn't fail itself: the calling code
    # collects all problems and finishes with one summary report.
    if len(arg) > 4096 or "\0" in arg or "\r" in arg or "\n" in arg:
        return f"REJECT {stem}: oversized/control-character argument"
    if arg in MARKERS:
        return None
    flag, sep, value = arg.partition("=")
    if flag == "--new":
        ok = not sep
    elif not sep:
        ok = False
    elif flag == "--name":
        ok = bool(PROFILE_NAME.fullmatch(value))
    elif flag in {"--template", "--import"}:
        ok = bool(TEMPLATE_NAME.fullmatch(value))
    elif flag == "--filter-l3":
        ok = value in {"ipv4", "ipv6"}
    elif flag in {"--filter-tcp", "--wf-tcp-out"}:
        ok = valid_ports(value, "%GameFilterTCP%")
    elif flag in {"--filter-udp", "--wf-udp-out"}:
        ok = valid_ports(value, "%GameFilterUDP%")
    elif flag == "--filter-l7":
        ok = all(proto in L7_PROTOS for proto in value.split(","))
    elif flag == "--payload":
        ok = all(kind in PAYLOAD_TYPES for kind in value.removeprefix("~").split(","))
    elif flag in {"--in-range", "--out-range"}:
        ok = bool(RANGE.fullmatch(value))
    elif flag in LIST_VALUES:
        ok = value in LIST_VALUES[flag]
    elif flag in {"--hostlist-domains", "--hostlist-exclude-domains"}:
        domains = value.split(",")
        ok = len(domains) <= 64 and all(SAFE_DOMAIN.fullmatch(d) for d in domains)
    elif flag == "--lua-init":
        ok = value.startswith("@%LUA%") and value[len("@%LUA%"):] in LUA_FILES
    elif flag == "--lua-desync":
        ok = valid_desync(value)
    elif flag == "--blob":
        ok = valid_blob(value)
    elif flag in {"--wf-tcp-empty", "--ipcache-hostname"}:
        ok = value in {"0", "1"}
    elif flag == "--ipcache-lifetime":
        ok = bounded_int(value, 0, 2_147_483_647)
    else:
        ok = False
    if not ok:
        return f"REJECT {stem}: unsafe/unknown winws2 argument {arg!r}"
    return None


# ── Parsing ─────────────────────────────────────────────────────────────────

def make_id(stem):
    # "general" → general; "general (ALT11)" → alt11;
    # "general (FAKE TLS AUTO ALT2)" → fake_tls_auto_alt2
    m = re.search(r"\(([^)]+)\)", stem)
    if not m:
        return "general", "general"
    inner = m.group(1).strip()
    sid = re.sub(r"[^a-z0-9]+", "_", inner.lower()).strip("_")
    return sid, inner   # name = as in the parentheses (ALT11, FAKE TLS AUTO ALT2)


def tokenize(text):
    # Spaces outside quotes split arguments; quotes are removed (Command quotes
    # itself). cmd's `^!` escape becomes a literal `!`.
    args = []
    for tok in re.findall(r'(?:[^\s"]|"[^"]*")+', text):
        tok = tok.replace('"', "").replace("^!", "!")
        if tok:
            args.append(tok)
    return args


def parse_command(text):
    # The winws2 command runs from `winws2.exe"` to the first line without a
    # trailing ^. cmd keeps a continuation across blank lines, and Flowseal 2.x
    # separates argument groups with them.
    marker = 'winws2.exe"'
    i = text.find(marker)
    if i < 0:
        return None
    lines = text[i + len(marker):].splitlines()
    buf = []
    for ln in lines:
        s = ln.rstrip()
        if not s.strip():
            continue
        cont = s.endswith("^")
        if cont:
            s = s[:-1]
        buf.append(s)
        if not cont:
            break
    return tokenize(" ".join(buf))


def lua_dir_functions():
    names = set()
    for path in glob.glob(os.path.join(LUA_DIR, "*.lua")):
        with open(path, encoding="utf-8", errors="replace") as f:
            for m in re.finditer(r"^function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(", f.read(), re.M):
                names.add(m.group(1))
    return names


def parse_blob_table(src):
    # lua/blobs.lua: `name = "file.bin",` entries of the `blobs` table.
    path = os.path.join(src, "lua", "blobs.lua")
    if not os.path.isfile(path):
        return {}
    with open(path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    table = {}
    for m in re.finditer(r'^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([A-Za-z0-9._-]+\.bin)"', text, re.M):
        table[m.group(1)] = m.group(2)
    return table


INLINE_REP = re.compile(
    r"([A-Za-z_][A-Za-z0-9_]{0,63})\s*=\s*string\.rep\(\s*string\.char\(\s*(\d{1,3})\s*\)\s*,\s*(\d{1,4})\s*\)\Z"
)


def inline_blob(value):
    # The only inline Lua Flowseal ships: NAME=string.rep(string.char(N),K).
    # Same bytes as a hex blob, without running code.
    m = INLINE_REP.fullmatch(value.strip())
    if not m:
        return None
    byte, count = int(m.group(2)), int(m.group(3))
    if byte > 255 or not 1 <= count <= 2048:
        return None
    return f"--blob={m.group(1)}:0x{f'{byte:02x}' * count}"


def blob_refs(args, table):
    refs = []
    for arg in args:
        if not arg.startswith("--lua-desync="):
            continue
        _, _, params = arg[len("--lua-desync="):].partition(":")
        for part in params.split(":") if params else []:
            key, _, val = part.partition("=")
            for item in val.split(","):
                if item in table and item not in refs:
                    refs.append(item)
    return refs


def blob_args(refs, table, defined):
    return [f"--blob={name}:@%BIN%{table[name]}" for name in refs if name not in defined]


def defined_blobs(args):
    return {a[len("--blob="):].split(":", 1)[0] for a in args if a.startswith("--blob=")}


def convert(raw, table, stem, problems):
    # Rewrite Flowseal's Lua loading into the reviewed form.
    out = []
    inline = []
    blobs_at = None
    for arg in raw:
        if arg.startswith("--lua-init="):
            value = arg[len("--lua-init="):]
            if value.startswith("@"):
                name = value[1:]
                for prefix in ("%LUA%", "..\\lua\\", "../lua/"):
                    if name.startswith(prefix):
                        name = name[len(prefix):]
                        break
                else:
                    problems.append(f"REJECT {stem}: Lua outside the lua directory: {arg!r}")
                    continue
                if name == "blobs.lua":
                    blobs_at = len(out)
                    continue
                out.append(f"--lua-init=@%LUA%{name}")
                continue
            converted = inline_blob(value)
            if converted is None:
                problems.append(f"REJECT {stem}: inline Lua is not allowed: {arg!r}")
                continue
            inline.append(converted)
            continue
        out.append(arg)
    refs = blob_refs(out, table)
    # Converted inline blobs join the table blobs: every blob of a strategy is
    # defined before the scripts load, the same layout the custom-strategy
    # editor (custom.rs) gives a pasted line.
    extra = blob_args(refs, table, defined_blobs(out + inline)) + inline
    if extra:
        if blobs_at is None:
            # Blob names from the table used without blobs.lua: load them up front.
            blobs_at = 0
        out[blobs_at:blobs_at] = extra
    return out


def check_structure(args, stem, functions, problems, markers=("%YoutubeWSOptions%", "%YoutubeWSProfile%")):
    for marker in markers:
        if args.count(marker) > 1:
            problems.append(f"REJECT {stem}: {marker} appears more than once")
    if markers and "%YoutubeWSActions%" in args:
        problems.append(f"REJECT {stem}: %YoutubeWSActions% belongs to service.bat only")
    if "%YoutubeWSProfile%" in args and "%YoutubeWSOptions%" not in args:
        problems.append(f"REJECT {stem}: %YoutubeWSProfile% without %YoutubeWSOptions%")
    names = defined_blobs(args)
    if len(names) != sum(1 for a in args if a.startswith("--blob=")):
        problems.append(f"REJECT {stem}: duplicate --blob names")
    for arg in args:
        if arg.startswith("--lua-desync="):
            func = arg[len("--lua-desync="):].split(":", 1)[0]
            if func not in functions:
                problems.append(f"REJECT {stem}: desync function {func!r} is not defined in the bundled Lua")
        elif arg.startswith("--lua-init=@%LUA%"):
            name = arg[len("--lua-init=@%LUA%"):]
            if not os.path.isfile(os.path.join(LUA_DIR, name)):
                problems.append(f"REJECT {stem}: {name} is not bundled with the app")


def parse_youtube_ws(src, table, functions, problems):
    # service.bat: the YouTube WS options/profile and its modes.
    path = os.path.join(src, "service.bat")
    with open(path, encoding="utf-8", errors="replace") as f:
        text = f.read().replace("\r\n", "\n")
    default = re.search(r'set "YoutubeWSRequestedMode=([a-z0-9-]+)"', text)
    options = re.search(r'^\s*set "YoutubeWSOptions=(--.*)"\s*$', text, re.M)
    profile = re.search(r'^\s*set "YoutubeWSProfile=(--.*)"\s*$', text, re.M)
    if not (default and options and profile):
        problems.append("REJECT service.bat: YouTube WS options/profile/default not found")
        return None
    modes = []
    for m in re.finditer(r'^\s*call :youtube_ws_mode ([a-z0-9-]+)(.*)$', text, re.M):
        mode_id, rest = m.group(1), m.group(2)
        if mode_id == "disabled":
            continue
        quoted = re.findall(r'"([^"]*)"', rest)
        actions = tokenize(quoted[0]) if quoted else []
        extra = tokenize(quoted[1]) if len(quoted) > 1 else []
        modes.append({"id": mode_id, "actions": actions, "extra": extra})
    if not modes or len(modes) > 8:
        problems.append(f"REJECT service.bat: unexpected YouTube WS mode count {len(modes)}")
        return None
    opts = convert(tokenize(options.group(1)), table, "youtube-ws options", problems)
    prof = tokenize(profile.group(1))
    for mode in modes:
        refs = blob_refs(mode["actions"], table)
        mode["extra"] = mode["extra"] + blob_args(refs, table, defined_blobs(mode["extra"]))
    data = {"default": default.group(1), "options": opts, "profile": prof, "modes": modes}
    if (prof.count("%YoutubeWSActions%") != 1 or not prof or prof[-1] != "--new"
            or "%YoutubeWSOptions%" in prof or "%YoutubeWSProfile%" in prof):
        problems.append("REJECT service.bat: the YouTube WS profile must hold one %YoutubeWSActions% and end with --new")
    for mode in modes:
        if any(a == "--new" or a.startswith("%") for a in mode["actions"]):
            problems.append(f"REJECT service.bat: YouTube WS mode {mode['id']} actions leave the profile")
        if any(a.split("=", 1)[0] not in WS_GLOBAL_FLAGS for a in mode["extra"]):
            problems.append(f"REJECT service.bat: YouTube WS mode {mode['id']} extras must be global options")
    ids = [m["id"] for m in modes]
    if len(ids) != len(set(ids)) or not all(re.fullmatch(r"[a-z0-9-]{1,32}", i) for i in ids):
        problems.append("REJECT service.bat: invalid YouTube WS mode ids")
    if data["default"] != "disabled" and data["default"] not in ids:
        problems.append(f"REJECT service.bat: unknown default YouTube WS mode {data['default']!r}")
    groups = [("options", opts), ("profile", prof)]
    groups += [(f"mode {m['id']}", m["actions"] + m["extra"]) for m in modes]
    for label, args in groups:
        for arg in args:
            problem = validate_arg(arg, f"youtube-ws {label}")
            if problem:
                problems.append(problem)
        check_structure(args, f"youtube-ws {label}", functions, problems, markers=())
    for arg in opts:
        if arg.split("=", 1)[0] not in WS_GLOBAL_FLAGS:
            problems.append(f"REJECT youtube-ws options: {arg!r} is not a global option")
    return data


def main():
    src, out = sys.argv[1], sys.argv[2]
    table = parse_blob_table(src)
    functions = lua_dir_functions()
    strategies = []
    problems = []
    for path in sorted(glob.glob(os.path.join(src, "general*.bat"))):
        stem = os.path.splitext(os.path.basename(path))[0]
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read().replace("\r\n", "\n")
        raw = parse_command(text)
        if not raw:
            if 'winws.exe"' in text:
                problems.append(f"REJECT {stem}: a zapret1 (winws.exe) strategy; this channel is zapret2-only")
            else:
                print(f"SKIP (нет winws2): {stem}", file=sys.stderr)
            continue
        args = convert(raw, table, stem, problems)
        if len(args) > 512:
            problems.append(f"REJECT {stem}: too many winws2 arguments ({len(args)})")
            continue
        for arg in args:
            problem = validate_arg(arg, stem)
            if problem:
                problems.append(problem)
        check_structure(args, stem, functions, problems)
        sid, name = make_id(stem)
        strategies.append({
            "id": sid,
            "name": name,
            "desc": DESC.get(sid, "Профиль обхода DPI на движке zapret2."),
            # Any new upstream strategy stays manual until we explicitly
            # review it and add its id to the verified auto-pick set.
            "experimental": sid not in AUTO_PICK_IDS,
            "args": args,
        })
    youtube_ws = parse_youtube_ws(src, table, functions, problems)
    for name, file in table.items():
        if not BLOB_NAME.fullmatch(name) or name.startswith("fake_default_"):
            problems.append(f"REJECT blobs.lua: invalid blob name {name!r}")
        if not SAFE_BIN.fullmatch("%BIN%" + file):
            problems.append(f"REJECT blobs.lua: invalid blob file {file!r}")

    # Fail-closed: not a single argument outside the allowlist reaches the
    # files the channel signs and hands to an elevated winws2.exe.
    if problems:
        for problem in problems:
            print(problem, file=sys.stderr)
        raise SystemExit(
            f"REJECT: {len(problems)} problem(s) outside the reviewed surface; "
            "review them and extend gen_strategies.py together with dpi.rs"
        )

    ids = [strategy["id"] for strategy in strategies]
    if len(ids) != len(set(ids)):
        raise SystemExit("REJECT: duplicate strategy ids")
    missing = sorted(AUTO_PICK_IDS - set(ids))
    if missing:
        raise SystemExit("REJECT: required strategies missing: " + ", ".join(missing))
    if len(strategies) > 64:
        raise SystemExit(f"REJECT: too many strategies ({len(strategies)})")

    # Sorting: general, ALT…, FAKE TLS…, SIMPLE FAKE…, the rest.
    def sortkey(s):
        if s["id"] == "general":
            return (0, 0, "")
        m = re.match(r"alt(\d*)$", s["id"])
        if m:
            return (1, int(m.group(1) or "1"), "")
        if s["id"].startswith("fake_tls"):
            return (2, 0, s["id"])
        if s["id"].startswith("simple_fake"):
            return (3, 0, s["id"])
        return (4, 0, s["id"])
    strategies.sort(key=sortkey)

    out_dir = os.path.dirname(os.path.abspath(out))
    os.makedirs(out_dir, exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(strategies, f, ensure_ascii=False, indent=1)
        f.write("\n")
    ws_out = os.path.join(out_dir, "youtube-ws.json")
    with open(ws_out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(youtube_ws, f, ensure_ascii=False, indent=1)
        f.write("\n")
    # The blobs.lua table, so a pasted Flowseal .bat line can be translated
    # into --blob arguments by the custom-strategy editor the same way.
    blobs_out = os.path.join(out_dir, "blobs.json")
    with open(blobs_out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(dict(sorted(table.items())), f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"OK: {len(strategies)} стратегий → {out}")
    for s in strategies:
        print(f"  {s['id']:24} ({len(s['args'])} args)  {s['name']}")
    print(f"OK: YouTube WS ({youtube_ws['default']}; {', '.join(m['id'] for m in youtube_ws['modes'])}) → {ws_out}")


if __name__ == "__main__":
    main()

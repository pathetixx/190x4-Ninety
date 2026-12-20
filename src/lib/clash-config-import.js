// Import only embedded servers. Never follow provider URLs, open paths or
// pass a foreign controller, DNS settings or routing rules to the runtime.
import { FAILSAFE_SCHEMA, load, mergeTag } from "/vendor/js-yaml.mjs";
import { safeJsonParse } from "/lib/config-format.js";
import { parseLink } from "/lib/protocol-parsers.js";
import { isPlainObject } from "/lib/share-link.js";
import { singboxOutboundToLink } from "/lib/singbox-config-import.js";

// Keep unquoted passwords and Reality short IDs verbatim, including leading
// zeroes. Convert numbers and booleans only where the field calls for them.
const YAML_OPTIONS = {
  schema: FAILSAFE_SCHEMA.withTags(mergeTag),
  maxDepth: 40,
  maxAliases: 2048,
  maxTotalMergeKeys: 10000,
};

function readConfig(text) {
  if (typeof text !== "string") return text;
  if (text.length > 10 * 1024 * 1024) return null;
  try {
    return safeJsonParse(text) ?? load(text, YAML_OPTIONS);
  } catch {
    // YAML errors include a source snippet that can contain credentials.
    return null;
  }
}

function check(condition) {
  if (!condition) throw new Error("Unsupported Clash entry");
}

// Never stringify an arbitrary YAML collection. Aliases may be recursive.
function scalar(value, fallback = "") {
  if (value == null) return fallback;
  check(typeof value === "string" || typeof value === "number");
  const text = String(value);
  check(text.length <= 8192);
  return text;
}

function required(value) {
  const text = scalar(value);
  check(text.trim());
  return text;
}

function flag(value) {
  if (typeof value === "boolean") return value;
  const text = scalar(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  check(["", "false", "0", "no", "off"].includes(text));
  return false;
}

function integer(value, max = 65535) {
  const text = required(value);
  check(/^\d+$/.test(text) && Number(text) <= max);
  return Number(text);
}

function list(value) {
  if (!Array.isArray(value)) return scalar(value);
  check(value.length <= 64);
  return scalar(value.map(item => required(item)).join(","));
}

function tlsOptions(proxy, type) {
  const reality = proxy["reality-opts"];
  const enabled = flag(proxy.tls) || !["vless", "vmess"].includes(type);
  if (reality != null) {
    check(type === "vless" && isPlainObject(reality) && (enabled || proxy.tls == null));
  }
  if (!enabled && !reality) return undefined;
  const tls = {
    enabled: true,
    server_name: scalar(proxy.servername || proxy.sni),
    insecure: flag(proxy["skip-cert-verify"]),
    alpn: list(proxy.alpn),
    utls: { fingerprint: scalar(proxy["client-fingerprint"]) },
  };
  if (reality) {
    tls.reality = {
      public_key: required(reality["public-key"]),
      short_id: scalar(reality["short-id"]),
    };
  }
  return tls;
}

function transportOptions(proxy) {
  const type = scalar(proxy.network, "tcp").toLowerCase();
  if (!type || type === "tcp" || type === "raw") return undefined;
  const opts = proxy[type + "-opts"] ?? {};
  check(isPlainObject(opts));
  if (type === "grpc") {
    return { type, service_name: scalar(opts["grpc-service-name"]) };
  }
  if (type === "ws" || type === "httpupgrade") {
    const headers = opts.headers ?? proxy["ws-headers"] ?? {};
    check(isPlainObject(headers));
    const keys = Object.keys(headers);
    check(!keys.length || (keys.length === 1 && keys[0].toLowerCase() === "host"));
    const host = scalar(keys.length ? headers[keys[0]] : opts.host);
    const path = scalar(opts.path ?? proxy["ws-path"]);
    if (type === "httpupgrade" || flag(opts["v2ray-http-upgrade"])) {
      check(!flag(opts["v2ray-http-upgrade-fast-open"]));
      return { type: "httpupgrade", host, path };
    }
    return {
      type, path, headers: { Host: host },
      max_early_data: integer(opts["max-early-data"] ?? 0, 0xffffffff),
      early_data_header_name: scalar(opts["early-data-header-name"]),
    };
  }
  if (type === "h2" || type === "http") {
    const path = Array.isArray(opts.path) ? opts.path[0] : opts.path;
    return { type: "http", path: scalar(path), host: list(opts.host ?? opts.headers?.Host) };
  }
  // An unrecognized transport must never silently become plain TCP.
  throw new Error("Unsupported Clash transport");
}

function portRanges(value) {
  return list(value).split(",").map(item => {
    const parts = item.trim().split("-");
    check(parts.length <= 2);
    const start = integer(parts[0]);
    const end = integer(parts[1] ?? parts[0]);
    check(start > 0 && end >= start);
    return start + ":" + end;
  });
}

// Translate a whitelist of fields to the existing share-link builders. This
// gives file imports, refreshes and exported links the same profile shape.
function outbound(proxy, type) {
  // A chained server cannot be dialed on its own. In Clash, "fingerprint"
  // pins a certificate and is distinct from the uTLS client fingerprint.
  check(!proxy["dialer-proxy"] && !proxy.fingerprint && !proxy["name-cert-verify"]
    && !proxy.certificate && !proxy["private-key"] && !proxy["ca-str"] && !proxy.ca
    && !flag(proxy["ech-opts"]?.enable) && !proxy["interface-name"]);
  const server = required(proxy.server).trim();
  check(!/[\s/?#@\\]/.test(server));
  const node = { type, tag: scalar(proxy.name) || server, server };
  if (type === "hysteria2" && proxy.ports) {
    node.server_ports = portRanges(proxy.ports);
  } else {
    node.server_port = integer(proxy.port);
    check(node.server_port > 0);
  }

  if (type === "ss" || type === "shadowsocks") {
    check(!proxy.plugin && !flag(proxy.tls) && !flag(proxy["udp-over-tcp"]));
    return { ...node, type: "shadowsocks", method: required(proxy.cipher), password: required(proxy.password) };
  }
  if (type === "socks5") {
    check(!flag(proxy.tls));
    return { ...node, type: "socks", username: scalar(proxy.username), password: scalar(proxy.password) };
  }

  node.tls = tlsOptions(proxy, type);
  if (type === "vless" || type === "vmess" || type === "trojan") {
    node.transport = transportOptions(proxy);
    if (type === "trojan") return { ...node, password: required(proxy.password) };
    node.uuid = required(proxy.uuid);
    check(!proxy["packet-encoding"] || proxy["packet-encoding"] === "xudp");
    if (type === "vmess") {
      return { ...node, security: scalar(proxy.cipher, "auto"), alter_id: integer(proxy.alterId ?? 0) };
    }
    check(!proxy.encryption || proxy.encryption === "none");
    return { ...node, flow: scalar(proxy.flow) };
  }
  node.password = required(proxy.password);
  if (type === "anytls") return node;
  if (type === "hysteria2") {
    const obfs = { type: scalar(proxy.obfs), password: scalar(proxy["obfs-password"]) };
    return { ...node, obfs, up: scalar(proxy.up), down: scalar(proxy.down) };
  }
  if (type === "tuic") {
    const mode = scalar(proxy["udp-relay-mode"], "native");
    check(!proxy.token && ["native", "quic"].includes(mode));
    node.tls.disable_sni = flag(proxy["disable-sni"]);
    return {
      ...node, uuid: required(proxy.uuid), udp_relay_mode: mode,
      congestion_control: scalar(proxy["congestion-controller"], "bbr"),
      zero_rtt_handshake: flag(proxy["reduce-rtt"]),
    };
  }
  throw new Error("Unsupported Clash protocol");
}

export function parseClashConfig(input) {
  const root = readConfig(input);
  const profiles = [];
  const unsupported = new Set();
  const seenLists = new Set();
  let skipped = 0;
  for (const config of Array.isArray(root) ? root : [root]) {
    // Aliases can refer back to a whole list in an array of configs.
    if (!Array.isArray(config?.proxies) || seenLists.has(config.proxies)) continue;
    seenLists.add(config.proxies);
    for (const proxy of config.proxies) {
      let type = "unknown";
      try {
        check(isPlainObject(proxy));
        type = required(proxy.type).toLowerCase();
        const result = singboxOutboundToLink(outbound(proxy, type));
        profiles.push(parseLink(result.link));
      } catch {
        skipped++;
        unsupported.add(type);
      }
    }
  }
  return { profiles, skipped, unsupported: [...unsupported] };
}

// Shared by panel import, stored profile validation and strict server selection.
import { bareHost, hostForUri, isPlainObject } from "/lib/share-link.js";

export const XRAY_RAW_PROTOCOLS = new Set(["vless", "vmess", "trojan", "shadowsocks", "hysteria"]);
export const XRAY_GROUP_STRATEGIES = new Set(["leastload", "leastping", "random", "roundrobin"]);
export const XRAY_GROUP_MAX_MEMBERS = 64;

export function plainUuidValid(s) {
  return /^[0-9a-f]{32}$/i.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

// Xray accepts unwrapped UUIDs and custom VLESS identifiers up to 30 bytes.
export function xrayVlessIdValid(id) {
  return typeof id === "string" && id.length > 0
    && (plainUuidValid(id) || new TextEncoder().encode(id).length <= 30);
}

export function xrayDialerOf(outbound) {
  return String(outbound?.streamSettings?.sockopt?.dialerProxy || outbound?.proxySettings?.tag || "");
}

// Xray expects a host here. Credentials, URI paths and ports belong in
// other fields. Use URL parsing for IPv6 and internationalized hostnames.
function validAddress(address) {
  if (typeof address !== "string" || !address || /[\s/@\\?#%]/.test(address)) return false;
  const ipv6 = address.includes(":");
  if (/[[\]]/.test(address) && (!ipv6 || !address.startsWith("[") || !address.endsWith("]"))) return false;
  try {
    const host = new URL("http://" + hostForUri(address)).hostname.replace(/\.$/, "");
    if (ipv6) return host.startsWith("[") && host.endsWith("]");
    return host.length <= 253 && host.split(".").every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label));
  } catch {
    return false;
  }
}

// Check every destination passed to Xray, including secondary entries. A
// freedom dialer shapes its parent's connection and has no server of its own.
export function xrayEndpoints(outbound) {
  const settings = outbound?.settings;
  if (!isPlainObject(settings)) return [];
  if ([settings.address, settings.vnext, settings.servers].filter(v => v != null).length !== 1) return [];
  const entries = settings.vnext ?? settings.servers ?? [settings];
  if (!Array.isArray(entries) || !entries.length) return [];
  for (const entry of entries) {
    if (!validAddress(entry?.address)) return [];
    const port = entry.port;
    if (typeof port !== "number" && !(typeof port === "string" && /^\d+$/.test(port))) return [];
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) return [];
  }
  return entries;
}

// Xray 26.12.22 removed vnext and servers. Keep the original panel data in
// storage for stable profile identities, and flatten only the runtime copy.
// A bridge outbound must represent a single endpoint and account.
export function xrayBridgeSettings(outbound) {
  const entries = xrayEndpoints(outbound);
  if (entries.length !== 1) return null;
  const [endpoint] = entries;
  const settings = outbound.settings;
  const protocol = String(outbound.protocol).toLowerCase();
  let user;
  if (settings.vnext) {
    if (protocol !== "vless" && protocol !== "vmess") return null;
    if (!Array.isArray(endpoint.users) || endpoint.users.length !== 1 || !isPlainObject(endpoint.users[0])) return null;
    user = endpoint.users[0];
  }
  const flat = { ...settings, ...endpoint, ...user, address: bareHost(endpoint.address), port: Number(endpoint.port) };
  delete flat.vnext;
  delete flat.servers;
  delete flat.users;
  if (protocol === "vless") {
    if (!xrayVlessIdValid(flat.id)) return null;
    if (!flat.encryption) flat.encryption = "none";
  }
  return flat;
}

// A candidate cannot be detached from a missing, invalid or cyclic relay.
export function xrayChain(outbound, byTag, hops = null) {
  const chain = [];
  const seen = new Set();
  let current = outbound;
  while (current && chain.length < XRAY_GROUP_MAX_MEMBERS) {
    if (seen.has(current.tag)) return null;
    const next = xrayDialerOf(current);
    if (next) hops?.add(next);
    const protocol = String(current.protocol || "").toLowerCase();
    if (protocol !== "freedom" || !chain.length) {
      if (!XRAY_RAW_PROTOCOLS.has(protocol) || !xrayBridgeSettings(current)) return null;
    }
    chain.push(current);
    seen.add(current.tag);
    if (!next) return chain;
    if (current.proxySettings?.tag && current.proxySettings.tag !== next) return null;
    current = byTag.get(next);
  }
  return null;
}

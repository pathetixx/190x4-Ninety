// Shared by panel import, stored profile validation and strict server selection.
import { bareHost, isPlainObject } from "/lib/share-link.js";

export const XRAY_RAW_PROTOCOLS = new Set(["vless", "vmess", "trojan", "shadowsocks", "hysteria"]);
export const XRAY_GROUP_STRATEGIES = new Set(["leastload", "leastping", "random", "roundrobin"]);
export const XRAY_GROUP_MAX_MEMBERS = 64;

export function xrayDialerOf(outbound) {
  return String(outbound?.streamSettings?.sockopt?.dialerProxy || outbound?.proxySettings?.tag || "");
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
    if (typeof entry?.address !== "string" || !bareHost(entry.address) || /\s/.test(entry.address)) return [];
    const port = entry.port;
    if (typeof port !== "number" && !(typeof port === "string" && /^\d+$/.test(port))) return [];
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) return [];
  }
  return entries;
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
      if (!XRAY_RAW_PROTOCOLS.has(protocol) || !xrayEndpoints(current).length) return null;
    }
    chain.push(current);
    seen.add(current.tag);
    if (!next) return chain;
    if (current.proxySettings?.tag && current.proxySettings.tag !== next) return null;
    current = byTag.get(next);
  }
  return null;
}

import { DEFAULT_OPTIONS } from "/lib/options.js";

// Explicit per-server rules still need the selected source's outbounds.
export function standaloneWarp(options) {
  const rules = options.route?.customRules;
  return !options.privacy?.strictTunnel && !!options.warp?.enabled
    && options.warp.mode === "direct"
    && !(Array.isArray(rules) && rules.some(r => r?.enabled !== false && r?.action === "node"));
}

export function warpPeerAddress(endpoint) {
  const value = String(endpoint || "").trim();
  return !value || /^auto[46]?$/i.test(value) ? DEFAULT_OPTIONS.warp.endpoint : value;
}

// Only the direct IPv4 path can use a local WireGuard measurement.
// The core resolves the normal Cloudflare hostname for all other paths.
export async function selectWarpPeer(warp, invoke, allowDirect) {
  if (!allowDirect || warp?.mode !== "direct" || !/^auto4?$/i.test(warp.endpoint)) return null;
  const results = await invoke("warp_scan_endpoints", { mode: "wg", topN: 1, deep: !!warp.deepScan });
  const best = results?.[0];
  if (best?.method !== "wg" || !best.ip || !best.port) return null;
  return `${best.ip}:${best.port}`;
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadOptions, updateOption } from "/lib/options.js";
import { buildConfig, parseLink } from "/lib/singbox.js";
import { selectWarpPeer, standaloneWarp } from "/lib/warp-runtime.js";

const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
};
const probes = [];
globalThis.window = { __TAURI__: { core: { invoke: async (command, { dns }) => {
  assert.equal(command, "dns_probe");
  probes.push(dns);
  return { status: dns === "https://dead.example/dns-query" ? "dead" : "ok" };
} } } };
const { ensureWorkingDirectDns, FALLBACKS } = await import("/lib/dns-guard.js");
const { pickEffectiveNode } = await import("/lib/clash-api.js");

const warpInfo = { private_key: "test", peer_public_key: "peer", client_id: "AAAA", local_ipv4: "192.0.2.9" };
const source = { kind: "single", profile: parseLink("trojan://test@server.example:443?security=tls#Server") };
function direct(endpoint = "auto") {
  const options = loadOptions();
  Object.assign(options.warp, { enabled: true, mode: "direct", endpoint });
  return options;
}

test("the first WARP connection uses the verified DNS replacement", async () => {
  const dead = "https://dead.example/dns-query";
  updateOption("dns.directAddress", dead);
  const options = direct();
  await ensureWorkingDirectDns({ runtimeOptions: options });
  assert.deepEqual(probes, [dead, dead, FALLBACKS[0]]);
  assert.equal(loadOptions().dns.directAddress, FALLBACKS[0]);
  const { config } = buildConfig({ options, warpInfo, mode: "tun" });
  assert.equal(config.dns.servers.find(s => s.tag === "dns-direct").server, new URL(FALLBACKS[0]).hostname);
  assert.equal(config.endpoints[0].domain_resolver, "dns-direct");
  assert.equal(config.endpoints[0].peers[0].address, "engage.cloudflareclient.com");
});

test("direct WARP ignores a broken active subscription and has its own delay target", () => {
  for (const mode of ["tun", "proxy", "systemProxy"]) {
    const { config, sidecars, xray } = buildConfig({
      source: { kind: "sub", nodes: [] }, mode, options: direct(), warpInfo, xray: true,
    });
    assert.deepEqual(config.outbounds.map(o => o.tag), ["direct"]);
    assert.equal(config.route.final, "warp");
    assert.equal(config.endpoints[0].detour, undefined);
    assert.equal(xray, null);
    assert.deepEqual(sidecars, []);
  }
  assert.equal(pickEffectiveNode({ proxies: { warp: {} } }), "warp");
  assert.throws(() => buildConfig({ source, options: direct(), mode: "tun", warpInfo: {} }));
});

test("explicit node rules and WARP over a proxy retain their outbound", () => {
  const options = direct();
  options.route.customRules = [{
    type: "domain", match: "suffix", values: ["example.org"], action: "node", target: { name: "Server" },
  }];
  const build = () => buildConfig({ options, source, mode: "tun", warpInfo }).config;
  const rule = build().route.rules.find(r => r.domain_suffix?.[0] === "example.org");
  assert.deepEqual(rule?.domain_suffix, ["example.org"]);
  assert.equal(rule.outbound, "proxy");
  options.route.customRules[0].enabled = false;
  assert.equal(standaloneWarp(options), true);
  options.warp.mode = "chain";
  assert.equal(build().endpoints[0].detour, "proxy");
  assert.equal(build().endpoints[0].peers[0].address, "engage.cloudflareclient.com");
});

test("automatic selection uses only WireGuard results and respects the connection policy", async () => {
  const warp = direct().warp;
  const scan = async (command, args) => {
    assert.equal(command, "warp_scan_endpoints");
    assert.deepEqual(args, { mode: "wg", topN: 1, deep: false });
    return [{ method: "wg", ip: "192.0.2.4", port: 2408 }];
  };
  assert.equal(await selectWarpPeer(warp, scan, true), "192.0.2.4:2408");
  assert.equal(warp.endpoint, "auto");
  assert.equal(await selectWarpPeer(warp, async () => [{ method: "tcp", ip: "192.0.2.4", port: 443 }], true), null);
  assert.equal(await selectWarpPeer(warp, assert.fail, false), null);
  assert.equal(await selectWarpPeer({ ...warp, mode: "chain" }, assert.fail, true), null);
  for (const endpoint of ["auto6", "custom.example:500", "[2001:db8::1]:2408"]) {
    assert.equal(await selectWarpPeer({ ...warp, endpoint }, assert.fail, true), null);
  }
});

test("automatic address families use the direct resolver and custom ports remain intact", () => {
  const build = endpoint => buildConfig({ options: direct(endpoint), mode: "tun", warpInfo }).config.endpoints[0];
  for (const family of [4, 6]) {
    const ep = build("auto" + family);
    assert.deepEqual(ep.domain_resolver, { server: "dns-direct", strategy: "ipv" + family + "_only" });
    assert.equal(ep.peers[0].address, "engage.cloudflareclient.com");
  }
  assert.equal(build("custom.example:500").peers[0].port, 500);
  assert.equal(build("[2001:db8::1]:2408").peers[0].address, "2001:db8::1");
  assert.throws(() => build("custom.example:70000"));
});

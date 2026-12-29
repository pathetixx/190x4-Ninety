import { test } from "node:test";
import assert from "node:assert/strict";

const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
};
const requests = [];
let response;
globalThis.window = { __TAURI__: { core: { invoke: async (cmd, args) => {
  if (cmd !== "fetch_subscription") return null;
  requests.push(args);
  return { status: 200, ...response };
} } } };
globalThis.document = { getElementById: () => null };

const { parseClientConfig } = await import("/lib/config-import.js");
const { importAddInput } = await import("/lib/add-modal.js");
const { buildConfig, buildIdleProbe } = await import("/lib/singbox.js");
const { DEFAULT_OPTIONS } = await import("/lib/options.js");
const { createSubscriptionAutoRefresh } = await import("/lib/subscription-auto-refresh.js");
const {
  detectAddInput, parseRemoteSubscription, loadSubscriptions, refreshSubscription, saveSubscriptions,
} = await import("/lib/subscriptions.js");

const uuid = "00000000-0000-4000-8000-000000000001";
const publicKey = Buffer.alloc(32, 7).toString("base64url");
const vless = { type: "vless", name: "One", server: "one.example", port: 443, uuid, tls: true };
const json = proxies => JSON.stringify({ proxies });
const yaml = `# A panel can include comments and a link such as ss://ignored
---
defaults: &defaults
  type: vless
  uuid: ${uuid}
  port: '443'
  tls: true
  skip-cert-verify: false
  client-fingerprint: firefox
"proxies":
  - <<: *defaults
    server: one.example
    name: "🇩🇪 Берлин #1"
    network: ws
    servername: tls.example
    alpn: [h2, http/1.1]
    ws-opts:
      path: /ws?value=a+b
      headers: {Host: cdn.example}
      max-early-data: 2048
      early-data-header-name: Sec-WebSocket-Protocol
  - <<: *defaults
    name: Reality
    server: '2001:db8::1'
    servername: edge.example
    flow: xtls-rprx-vision
    reality-opts: {public-key: ${publicKey}, short-id: 00123456}
proxy-groups: [{name: Custom, type: select, proxies: [Reality]}]
proxy-providers:
  upstream: {type: http, url: https://provider.example/list}
external-controller: 0.0.0.0:1234
dns: {nameserver: [dns.example]}
rules: ['MATCH,Custom']
`;

test("YAML, JSON, base64 and base64url use the same path for paste and subscriptions", () => {
  const indented = "    proxies:\n      - " + JSON.stringify(vless) + "\n    rules: []";
  for (const body of [yaml, indented, json([vless]), "{proxies: [{type: trojan, server: one.example, port: 443, password: demo}]}"]) {
    const expected = parseClientConfig(body);
    assert.ok(expected.profiles.length);
    assert.equal(expected.skipped, 0);
    for (const input of ["\uFEFF" + body, Buffer.from(body).toString("base64"), Buffer.from(body).toString("base64url")]) {
      const decision = detectAddInput(input);
      assert.equal(decision.kind, "client-config");
      assert.equal(decision.format, "clash");
      assert.deepEqual(parseClientConfig(decision.content), expected);
      assert.deepEqual(parseRemoteSubscription(input).profiles, expected.profiles);
    }
  }
});

test("Clash-like text in a URL or a server name does not override link detection", () => {
  assert.equal(detectAddInput("https://panel.example/sub?link=abc,proxies:xyz").kind, "url");
  assert.equal(detectAddInput("vless://test@demo.example:443#Group,proxies:default").kind, "config");
});

test("VLESS WebSocket and Reality survive config generation and the offline latency probe", () => {
  const { profiles: nodes } = parseRemoteSubscription(yaml);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].name, "🇩🇪 Берлин #1");
  assert.equal(nodes[1].host, "2001:db8::1");
  assert.equal(nodes[1].sid, "00123456");
  const { config } = buildConfig({ source: { kind: "sub", nodes }, mode: "proxy" });
  assert.doesNotMatch(JSON.stringify(config), /Custom|provider\.example|dns\.example|0\.0\.0\.0:1234/);
  const probe = buildIdleProbe(nodes.map((n, i) => ({ ...n, clashTag: "n" + i })), DEFAULT_OPTIONS, []);
  for (const { outbounds } of [config, probe]) {
    const ws = outbounds.find(node => node.transport?.type === "ws");
    assert.equal(ws.tls.server_name, "tls.example");
    assert.equal(ws.tls.utls.fingerprint, "firefox");
    assert.ok(!ws.tls.insecure);
    assert.deepEqual(ws.tls.alpn, ["h2", "http/1.1"]);
    assert.deepEqual(ws.transport, {
      type: "ws", path: "/ws?value=a+b", headers: { Host: "cdn.example" },
      max_early_data: 2048, early_data_header_name: "Sec-WebSocket-Protocol",
    });
  }
  const reality = config.outbounds.find(node => node.tls?.reality);
  assert.equal(reality.flow, "xtls-rprx-vision");
  assert.equal(reality.tls.reality.public_key, publicKey);
  assert.equal(reality.tls.reality.short_id, "00123456");
  const [bridged] = probe.xray.outbounds;
  assert.equal(bridged.settings.vnext[0].users[0].flow, reality.flow);
  assert.equal(bridged.streamSettings.realitySettings.publicKey, publicKey);
  assert.equal(bridged.streamSettings.realitySettings.shortId, "00123456");
});

test("Clash JSON maps protocol-specific credentials, transports, TLS and port hopping", () => {
  const password = "test+пароль/@#?:";
  const base = { port: 443, server: "node.example", password, sni: "edge.example" };
  const { profiles, skipped } = parseRemoteSubscription(json([
    { ...vless, type: "vmess", cipher: "auto", alterId: 1, network: "grpc", "grpc-opts": { "grpc-service-name": "api" } },
    { ...base, type: "trojan", network: "ws", "ws-path": "/ws", "ws-headers": { Host: "ws.example" } },
    { ...base, type: "ss", cipher: "aes-128-gcm" },
    { ...base, type: "hysteria2", obfs: "salamander", "obfs-password": "demo", ports: "443,500-550", up: "25 Mbps" },
    { ...base, type: "tuic", uuid, "udp-relay-mode": "quic", "congestion-controller": "cubic", "reduce-rtt": true },
    { ...base, type: "anytls", "skip-cert-verify": true, "client-fingerprint": "safari" },
    { ...base, type: "socks5", username: "test-user" },
  ]));
  assert.equal(skipped, 0);
  const { config } = buildConfig({ source: { kind: "sub", nodes: profiles }, mode: "proxy" });
  const out = Object.fromEntries(config.outbounds.map(o => [o.type, o]));
  for (const type of ["trojan", "shadowsocks", "hysteria2", "tuic", "anytls", "socks"]) {
    assert.equal(out[type].password, password);
  }
  assert.equal(out.vmess.alter_id, 1);
  assert.equal(out.vmess.transport.service_name, "api");
  assert.equal(out.trojan.tls.server_name, "edge.example");
  assert.equal(out.trojan.transport.headers.Host, "ws.example");
  assert.equal(out.shadowsocks.method, "aes-128-gcm");
  assert.deepEqual(out.hysteria2.server_ports, ["443:443", "500:550"]);
  assert.equal(out.hysteria2.obfs.password, "demo");
  assert.equal(out.hysteria2.up_mbps, 25);
  assert.equal(out.tuic.udp_relay_mode, "quic");
  assert.equal(out.tuic.congestion_control, "cubic");
  assert.equal(out.tuic.zero_rtt_handshake, true);
  assert.equal(out.anytls.tls.insecure, true);
  assert.equal(out.anytls.tls.utls.fingerprint, "safari");
  assert.equal(out.socks.username, "test-user");
});

test("mixed lists skip malformed or unsupported servers, preserve valid ones and collapse duplicates", () => {
  const invalid = [
    null, "string", {}, { ...vless, uuid: "" }, { ...vless, port: "443x" }, { ...vless, port: 70000 },
    { ...vless, type: "unknown" }, { ...vless, network: "unsupported" }, { ...vless, "dialer-proxy": "Chain" },
    { ...vless, "reality-opts": { "public-key": "invalid" } }, { ...vless, fingerprint: "certificate-pin" },
    { ...vless, "skip-cert-verify": "maybe" }, { ...vless, encryption: "unknown" },
    { ...vless, type: "ss", password: "example", cipher: "unsupported" },
    { ...vless, type: "socks5", tls: true }, { ...vless, server: "wrong.example#another" },
    { ...vless, "ech-opts": { enable: true } }, { ...vless, "packet-encoding": "packetaddr" },
  ];
  const { profiles, skipped } = parseRemoteSubscription(json([...invalid, vless, { ...vless, name: "Duplicate" }]));
  assert.equal(skipped, invalid.length);
  assert.deepEqual(profiles.map(p => p.name), ["One"]);
});

test("YAML preserves numeric-looking passwords and uses explicit booleans for TLS options", () => {
  const { profiles, skipped } = parseRemoteSubscription([
    "proxies:",
    "  - {type: trojan, server: example.test, port: 443, password: 001234, skip-cert-verify: 'false'}",
    "  - {type: ss, server: ss.test, port: 8388, cipher: aes-128-gcm, password: 12345678901234567890}",
    "  - {type: vmess, server: vm.test, port: 80, uuid: " + uuid + ", tls: false}",
    "  - {type: trojan, server: example.test, port: 443, password: demo, network: ws, ws-opts: {v2ray-http-upgrade: true, headers: {HOST: cdn.example}}}",
  ].join("\n"));
  assert.equal(skipped, 0);
  assert.equal(profiles[0].password, "001234");
  assert.ok(!profiles[0].insecure);
  assert.equal(profiles[1].password, "12345678901234567890");
  assert.equal(profiles[2].tlsMode, "none");
  assert.equal(profiles[3].type, "httpupgrade");
  assert.equal(profiles[3].host_header, "cdn.example");
});

test("malformed YAML, unsupported tags, recursive values and excessively nested data fail closed", () => {
  for (const body of [
    "proxies: [invalid", "proxies: !custom []", "proxies: &loop [*loop]",
    "proxies: [{type: trojan, server: node.example, port: 443, password: &loop [*loop]}]",
    "proxies: " + "[".repeat(60) + "]".repeat(60),
    "proxies: [&node " + JSON.stringify(vless) + ", " + "*node, ".repeat(2049) + "]",
    "proxies: []\n---\n" + json([vless]),
    "proxies: [" + JSON.stringify(vless) + "]\nproxies: []",
    "proxy-providers:\n  main: {type: file, path: file.yaml}",
  ]) {
    assert.equal(parseRemoteSubscription(body).profiles.length, 0);
  }
});

test("subscription URL auto-refreshes from YAML to JSON and retains the last valid list on error", async () => {
  response = { body: yaml, profile_update_interval_hours: 2 };
  const url = "https://panel.example/sub";
  const added = await importAddInput(url);
  assert.equal(added.activate, false);
  assert.match(added.message, /Clash/);
  const [original] = loadSubscriptions();
  assert.equal(original.profiles.length, 2);
  assert.equal(original.updateIntervalHours, 2);
  assert.equal(original.updateIntervalMode, "auto");
  let updated = 0;
  const auto = createSubscriptionAutoRefresh({
    getConnection: () => ({ state: "idle", desired: "idle", epoch: 1, idleReady: true, strict: false }),
    loadSubscriptions, refresh: refreshSubscription, onRefreshed: () => updated++,
  });
  await auto.tick();
  assert.equal(requests.length, 1);
  await saveSubscriptions([{ ...original, lastUpdate: 1 }]);
  const renamed = {
    ...vless, name: "Renamed", network: "ws", servername: "tls.example", alpn: ["h2", "http/1.1"],
    "client-fingerprint": "firefox",
    "ws-opts": { path: "/ws?value=a+b", headers: { Host: "cdn.example" }, "max-early-data": 2048 },
  };
  response = { body: json([{ ...vless, server: "new.example" }, renamed, { type: "unknown" }]), profile_update_interval_hours: 4 };
  await auto.tick();
  const [fresh] = loadSubscriptions();
  assert.equal(updated, 1);
  assert.equal(fresh.profiles[1].stableId, original.profiles[0].stableId);
  assert.equal(fresh.profiles[1].name, "Renamed");
  assert.equal(fresh.profiles[0].host, "new.example");
  assert.equal(fresh.skipped, 1);
  assert.equal(fresh.updateIntervalHours, 4);
  for (const body of ["proxies: [", "proxy-providers: {}", json([{ ...vless, port: 0 }])]) {
    response = { body };
    await assert.rejects(refreshSubscription(original.id), /Clash.*proxies/);
    assert.deepEqual(loadSubscriptions(), [fresh]);
  }
  assert.equal(requests.length, 5);
  assert.ok(requests.every(request => request.url === url && !request.format));
});

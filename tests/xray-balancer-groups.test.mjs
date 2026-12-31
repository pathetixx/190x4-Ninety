// Panel configs where a location is a balancer (main server + reserves, some behind
// a hop) become one profile, and the xray bridge brings that balancer up with tags,
// costs and hops of its own, like Happ does for the selected location.
import { test } from "node:test";
import assert from "node:assert/strict";

function makeStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: (i) => Array.from(data.keys())[i] ?? null,
    getItem: (k) => data.has(k) ? data.get(k) : null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    clear: () => data.clear(),
  };
}

globalThis.localStorage = makeStorage();
globalThis.window = {
  localStorage: globalThis.localStorage,
  __TAURI__: { core: { invoke: async () => { throw new Error("invoke is not expected here"); } } },
};

const { parseXrayConfig } = await import("/lib/xray-config-import.js");
const { buildConfig, buildIdleProbe, needsXrayBridge, nodeTag, strictPrivacyCandidates } = await import("/lib/singbox.js");
const { DEFAULT_OPTIONS } = await import("/lib/options.js");
const { nodeConfigIssue } = await import("/lib/node-validation.js");
const { preferXrayJson, assignStableNodeIds, parseRemoteSubscription } = await import("/lib/subscriptions.js");
const { nodeRuntimeFingerprint, nodeSemanticFingerprint } = await import("/lib/runtime-identity.js");
const { createStrictPrivacyPolicy } = await import("/lib/strict-privacy-policy.js");

const UUID = "89b3cbba-e6ac-485a-9481-976a0415eab9";
const PBK = "Q2nbIiYrQ0dNVWdlT1VJ0iIdSFdwY0xEb3dCVWRGQ3Q";

const vless = (tag, host, sockopt) => ({
  tag,
  protocol: "vless",
  settings: { address: host, port: 443, id: UUID, encryption: "none", flow: "xtls-rprx-vision" },
  streamSettings: {
    network: "tcp",
    security: "reality",
    realitySettings: { serverName: host, fingerprint: "chrome", publicKey: PBK, shortId: "ab" },
    ...(sockopt ? { sockopt } : {}),
  },
});

const hysteria = (tag, host) => ({
  tag,
  protocol: "hysteria",
  settings: { address: host, port: 443, version: 2 },
  streamSettings: {
    network: "hysteria",
    security: "tls",
    tlsSettings: { serverName: host },
    hysteriaSettings: { version: 2, auth: "pass" },
    finalmask: { quicParams: { congestion: "bbr" } },
  },
});

const DEFAULT_COSTS = [
  { regexp: true, match: "^proxy", value: 1 },
  { regexp: true, match: "^reserve-3", value: 100000000 },
  // A substring match with no value: Xray takes the weight from the matched text.
  { regexp: false, match: "reserve-7", value: 0 },
  { regexp: true, match: "^bridge", value: 1e15 },
];

function location(remarks, {
  hosts = { main: "main.example", bridge: "bridge.example", relay: "relay.example" },
  selector = ["proxy", "reserve", "bridge"],
  fallbackTag = "proxy",
  costs = DEFAULT_COSTS,
  routed = true,
} = {}) {
  return {
    remarks,
    outbounds: [
      vless("proxy", hosts.main),
      vless("reserve-3", hosts.main, { dialerProxy: "hymsk" }),
      vless("reserve-7", hosts.main, { dialerProxy: "fragment-out" }),
      vless("reserve-9", hosts.main, { dialerProxy: "missing" }),
      vless("bridge", hosts.bridge),
      hysteria("hymsk", hosts.relay),
      {
        tag: "fragment-out",
        protocol: "freedom",
        settings: { fragment: { packets: "tlshello", length: "100-200" }, redirect: "198.51.100.9:443" },
      },
      { tag: "direct", protocol: "freedom" },
      { tag: "block", protocol: "blackhole" },
    ],
    routing: {
      balancers: [{
        tag: "Auto_Balancer",
        selector,
        fallbackTag,
        strategy: { type: "leastLoad", settings: { expected: 1, costs } },
      }],
      rules: routed ? [{ type: "field", network: "tcp,udp", balancerTag: "Auto_Balancer" }] : [],
    },
    burstObservatory: {
      subjectSelector: ["proxy", "reserve"],
      pingConfig: {
        destination: "https://heavy.example/gallery/1.jpg",
        connectivity: "https://ru.example/favicon.png",
        httpMethod: "GET",
        interval: "30s",
        sampling: 3,
        timeout: "5s",
      },
    },
  };
}

const allIpHosts = { main: "203.0.113.1", bridge: "203.0.113.2", relay: "203.0.113.3" };

test("six Xray exits stay one German location for import, connection and measurement", () => {
  const config = location("Германия");
  config.outbounds = Array.from({ length: 6 }, (_, index) =>
    vless(index === 0 ? "proxy" : "reserve-" + index, "de" + index + ".example"));
  const { profiles, skipped } = parseRemoteSubscription(JSON.stringify([config]));
  assert.equal(skipped, 0);
  assert.equal(profiles.length, 1);
  const [node] = profiles;
  assert.equal(node.name, "Германия");
  assert.equal(node.balancer.candidates.length, 6);
  const live = buildConfig({ profile: node, mode: "proxy", xray: true });
  const idle = buildIdleProbe([{ ...node, clashTag: "proxy" }], DEFAULT_OPTIONS);
  assert.equal(idle.outbounds.length, 1);
  assert.equal(idle.endpoints.length, 0);
  for (const bridge of [live.xray, idle.xray]) {
    assert.equal(bridge.routing.balancers.length, 1);
    assert.equal(bridge.outbounds.filter(server => server.protocol === "vless").length, 6);
  }
});

test("локация с балансировщиком — один профиль с резервами и транзитными узлами", () => {
  const { profiles, skipped } = parseXrayConfig([location("🇩🇪 Германия")]);
  assert.equal(skipped, 1, "the reserve with a missing relay is reported once");
  assert.equal(profiles.length, 1, "одна строка на локацию, как в Happ");
  const [node] = profiles;
  assert.equal(node.proto, "xray");
  assert.equal(node.name, "🇩🇪 Германия");
  assert.equal(node.host, "main.example");
  assert.equal(node.port, 443);
  assert.equal(node.label, "REALITY +3");
  assert.equal(needsXrayBridge(node), true);
  assert.equal(nodeConfigIssue(node), null);

  const group = node.balancer;
  assert.deepEqual(group.candidates, ["proxy", "reserve-3", "reserve-7", "bridge"], "резерв с оборванной цепочкой выпал");
  assert.deepEqual(group.members.map((m) => m.tag), ["proxy", "reserve-3", "hymsk", "reserve-7", "fragment-out", "bridge"]);
  assert.equal(group.primary, "proxy");
  assert.deepEqual(group.costs, { proxy: 1, "reserve-3": 100000000, "reserve-7": 7, bridge: 1e15 });
  assert.deepEqual(group.strategy, { type: "leastLoad", settings: { expected: 1 } });
  assert.deepEqual(group.ping, { sampling: 3, timeout: "5s" }, "что и как часто проверять, решает мост");
  const freedom = group.members.find((m) => m.tag === "fragment-out");
  assert.equal(freedom.settings.redirect, undefined, "транзитный freedom не может увести соединение");
  assert.deepEqual(freedom.settings.fragment, { packets: "tlshello", length: "100-200" });
});

test("fallback на direct не становится основным: берётся самый дешёвый сервер", () => {
  const costs = [{ regexp: true, match: "^bridge", value: 1 }, { regexp: true, match: "^proxy", value: 5 }];
  const [node] = parseXrayConfig([location("Авто", { fallbackTag: "direct", costs })]).profiles;
  assert.equal(node.balancer.primary, "bridge");
  assert.equal(node.host, "bridge.example");
});

test("import keeps both routed groups and a standalone server without exposing their shared relay", () => {
  const config = location("EU");
  config.outbounds = [
    vless("de1", "de1.example", { dialerProxy: "relay" }),
    vless("de2", "de2.example"),
    vless("nl1", "nl1.example", { dialerProxy: "relay" }),
    vless("nl2", "nl2.example"),
    hysteria("relay", "relay.example"),
    vless("solo", "solo.example"),
  ];
  config.routing = {
    balancers: ["de", "nl"].map(tag => ({ tag, selector: [tag] })),
    rules: [
      { type: "field", domain: ["full:solo.example"], outboundTag: "solo" },
      { type: "field", network: "tcp", balancerTag: "de" },
      { type: "field", network: "udp", balancerTag: "nl" },
    ],
  };
  const { profiles, skipped } = parseXrayConfig(config);
  assert.equal(skipped, 0);
  assert.deepEqual(profiles.map(p => p.name), ["EU · de", "EU · nl", "EU · solo"]);
  assert.deepEqual(profiles.map(p => p.balancer?.candidates), [["de1", "de2"], ["nl1", "nl2"], undefined]);
  const { xray } = buildConfig({ source: { kind: "sub", nodes: profiles }, mode: "proxy", xray: true });
  assert.equal(xray.routing.balancers.length, 2);
  for (const prefix of ["g0", "g1"]) {
    assert.ok(xray.outbounds.some(o => o.tag === prefix + ".relay"));
  }
});

test("a location with a catch-all balancer does not advertise unused outbounds as exits", () => {
  const config = location("EU");
  config.outbounds = [
    vless("proxy", "main.example"),
    vless("reserve", "backup.example", { dialerProxy: "via" }),
    hysteria("via", "hop.example"),
    hysteria("unused", "other.example"),
    vless("spare", "spare.example"),
  ];
  const { profiles, skipped } = parseRemoteSubscription(JSON.stringify([config]));
  assert.equal(skipped, 0);
  assert.deepEqual(profiles.map(p => p.name), ["EU"]);
  assert.deepEqual(profiles[0].balancer.members.map(o => o.tag), ["proxy", "reserve", "via"]);
  assert.equal(strictPrivacyCandidates(profiles).length, 2);

  const [rule] = config.routing.rules;
  config.routing.rules = [{ ...rule, network: ["udp"] }, { ...rule, network: "tcp" }];
  assert.deepEqual(parseXrayConfig(config).profiles, profiles);

  config.routing.rules.unshift({ type: "field", domain: ["full:site.example"], outboundTag: "unused" });
  config.routing.balancers[0].fallbackTag = "spare";
  assert.deepEqual(parseXrayConfig(config).profiles.map(p => p.name), ["EU", "EU · unused", "EU · spare"]);
});

test("legacy Xray groups, hops and stored outbounds use flat runtime settings without rewriting profiles", () => {
  const config = location("EU");
  const proxy = vless("proxy", "one.example", { dialerProxy: "via" });
  const user = { id: UUID, encryption: "none", flow: "xtls-rprx-vision" };
  proxy.settings = { vnext: [{ address: "one.example", port: "443", users: [user] }] };
  const relay = { address: "relay.example", port: 443, password: "example" };
  const via = { tag: "via", protocol: "trojan", settings: { servers: [relay] } };
  const reserve = { tag: "reserve", protocol: "vmess", settings: {
    vnext: [{ address: "backup.example", port: 8443, users: [{ id: UUID, security: "auto" }] }],
  } };
  config.outbounds = [proxy, via, reserve];
  const [group] = parseXrayConfig(config).profiles;
  const standalone = {
    proto: "xray", host: relay.address, port: relay.port,
    outbound: { protocol: "shadowsocks", settings: { servers: [{ ...relay, method: "aes-256-gcm" }] } },
  };
  const nodes = [group, standalone];
  const before = structuredClone(nodes);
  const { xray } = buildConfig({ source: { kind: "sub", nodes }, mode: "proxy", xray: true });
  const idle = buildIdleProbe(nodes.map((n, i) => ({ ...n, clashTag: nodeTag(i, n) })), DEFAULT_OPTIONS);
  assert.deepEqual(idle.xray, xray);
  assert.deepEqual(xray.outbounds.map(o => o.settings), [
    { address: "one.example", port: 443, ...user }, relay,
    { address: "backup.example", port: 8443, id: UUID, security: "auto" },
    { ...relay, method: "aes-256-gcm" },
  ]);
  assert.equal(xray.outbounds[0].streamSettings.sockopt.dialerProxy, "g0.via");
  assert.deepEqual(nodes, before);
  const invalid = structuredClone(standalone);
  invalid.outbound.settings.servers.push(relay);
  assert.equal(nodeConfigIssue(invalid).code, "malformed");
  reserve.settings.vnext[0].users.push({ id: "another" });
  assert.equal(parseXrayConfig(config).skipped, 1);
});

test("partial routing or an unsupported balancer preserves independent outbounds", () => {
  const config = location("EU");
  config.outbounds = [
    vless("default", "default.example"), vless("proxy", "main.example"), vless("reserve", "backup.example"),
  ];
  const [rule] = config.routing.rules;
  rule.domain = ["full:site.example"];
  assert.deepEqual(parseXrayConfig(config).profiles.map(p => p.host), ["main.example", "default.example"]);
  delete rule.domain;
  config.routing.balancers.push({ tag: "other", selector: ["default"], strategy: { type: "unknown" } });
  config.routing.rules.unshift({ type: "field", network: "udp", balancerTag: "other" });
  assert.deepEqual(parseXrayConfig(config).profiles.map(p => p.host), ["main.example", "default.example"]);
});

test("invalid reserves, nested endpoints and broken relays are pruned before primary selection", () => {
  const config = location("DE", { selector: ["proxy"] });
  const badPrimary = vless("proxy", "bad.example");
  badPrimary.settings.port = 99999;
  const badRelay = hysteria("relay", "relay.example");
  badRelay.settings.port = 0;
  const nested = vless("proxy-3", "nested.example");
  nested.settings = { vnext: [{ address: "nested.example", port: 443 }, { address: "other.example", port: -1 }] };
  config.outbounds = [
    badPrimary, vless("proxy-1", "one.example"), vless("proxy-2", "two.example"),
    nested, vless("proxy-4", "via.example", { dialerProxy: "relay" }), badRelay,
  ];
  const { profiles, skipped } = parseXrayConfig(config);
  assert.equal(skipped, 3);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].host, "one.example");
  assert.deepEqual(profiles[0].balancer.candidates, ["proxy-1", "proxy-2"]);
  const corrupted = structuredClone(profiles[0]);
  corrupted.balancer.members[1].settings.port = 99999;
  assert.deepEqual(nodeConfigIssue(corrupted), { code: "malformed" });
});

test("a group keeps IP literals and IDNs but prunes malformed server addresses", () => {
  const config = location("DE", { selector: ["proxy"] });
  const valid = ["[2001:db8::1]", "2001:db8::2", "пример.рф", "198.51.100.1"];
  const invalid = ["host:443", "https://example.org", "user@example.org", "[::1", "bad..example", "198.51.100.999"];
  config.outbounds = [...valid, ...invalid].map((host, i) => vless("proxy-" + i, host));
  config.outbounds[0].settings.port = "443";
  const { profiles, skipped } = parseXrayConfig(config);
  assert.equal(skipped, invalid.length);
  const { xray } = buildConfig({ profile: profiles[0], mode: "proxy", xray: true });
  assert.deepEqual(xray.outbounds.map(o => o.settings.address), ["2001:db8::1", ...valid.slice(1)]);
  assert.equal(xray.outbounds[0].settings.port, 443);
  assert.equal(profiles[0].balancer.members[0].settings.port, "443");
});

test("the last working server retains its relay without probes or a one-server balancer", () => {
  const config = location("DE", { selector: ["proxy"] });
  config.outbounds = [
    vless("proxy", "one.example", { dialerProxy: "relay" }),
    vless("proxy-2", "", undefined),
    hysteria("relay", "relay.example"),
  ];
  const { profiles, skipped } = parseXrayConfig(config);
  assert.equal(skipped, 1);
  assert.equal(profiles.length, 1);
  const { xray } = buildConfig({ profile: profiles[0], mode: "proxy", xray: true });
  assert.equal(xray.routing.balancers, undefined);
  assert.equal(xray.burstObservatory, undefined);
  assert.equal(xray.routing.rules[0].outboundTag, "g0-proxy");
  assert.equal(xray.outbounds[0].streamSettings.sockopt.dialerProxy, "g0.relay");
  assert.equal(xray.outbounds[1].tag, "g0.relay");
});

test("без балансировщика в маршрутах и с одним годным сервером конфиг раскладывается как раньше", () => {
  const unrouted = parseXrayConfig([location("DE", { routed: false })]).profiles;
  assert.ok(unrouted.length > 1);
  assert.ok(unrouted.every((p) => !p.balancer));
  const single = parseXrayConfig([location("DE", { selector: ["proxy"] })]).profiles;
  assert.ok(single.every((p) => !p.balancer));
});

test("reordering reserves preserves location identity without changing the order sent to Xray", () => {
  const original = location("DE");
  const shuffled = structuredClone(original);
  [shuffled.outbounds[1], shuffled.outbounds[2]] = [shuffled.outbounds[2], shuffled.outbounds[1]];
  const old = { ...parseXrayConfig(original).profiles[0], stableId: "previous-id" };
  const [fresh] = assignStableNodeIds(parseXrayConfig(shuffled).profiles, [old], "sub");
  assert.equal(fresh.stableId, old.stableId);
  assert.equal(nodeRuntimeFingerprint(fresh), nodeRuntimeFingerprint(old));
  assert.deepEqual(fresh.balancer.candidates, ["proxy", "reserve-7", "reserve-3", "bridge"]);
  const { xray } = buildConfig({ profile: fresh, mode: "proxy", xray: true });
  assert.equal(xray.outbounds[1].tag, "g0-reserve-7");
  for (const change of [
    g => { g.primary = "bridge"; },
    g => { g.costs["reserve-3"] = 2; },
    g => { g.members.find(m => m.tag === "hymsk").settings.address = "changed.example"; },
    g => { g.members[0].settings.id = "changed"; },
  ]) {
    const changed = structuredClone(fresh);
    change(changed.balancer);
    assert.notEqual(nodeSemanticFingerprint(changed), nodeSemanticFingerprint(old));
  }
  for (const config of [original, shuffled]) config.routing.balancers[0].strategy.type = "roundRobin";
  assert.notEqual(nodeSemanticFingerprint(parseXrayConfig(original).profiles[0]),
    nodeSemanticFingerprint(parseXrayConfig(shuffled).profiles[0]));
});

test("ссылка на любой сервер локации покрыта группой при выборе JSON", () => {
  // The list shows the "bridge" the balancer falls back to, the link points at "proxy".
  const [node] = parseXrayConfig([location("DE", { fallbackTag: "bridge" })]).profiles;
  assert.equal(node.host, "bridge.example");
  const link = { proto: "vless", host: "main.example", port: 443, type: "tcp" };
  assert.equal(preferXrayJson([link], [node]), true);
  assert.equal(preferXrayJson([{ ...link, host: "other.example" }], [node]), false, "чужой сервер не покрыт");
});

test("мост: у каждой локации свой балансировщик, теги, веса и транзит", () => {
  const { profiles } = parseXrayConfig([location("DE"), location("NL")]);
  const { config: sb, xray } = buildConfig({
    source: { kind: "sub", subscription: { id: "s1" }, nodes: profiles },
    mode: "proxy",
    xray: true,
  });
  const bridges = sb.outbounds.filter((o) => o.type === "socks");
  assert.equal(bridges.length, 2);
  assert.deepEqual(xray.inbounds.map((i) => i.port), bridges.map((b) => b.server_port), "один порт на локацию");
  assert.deepEqual(xray.routing.rules.map((r) => [r.inboundTag[0], r.balancerTag]), [["in-0", "bal-0"], ["in-1", "bal-1"]]);

  const [de] = xray.routing.balancers;
  assert.deepEqual(de.selector, ["g0-"]);
  assert.equal(de.fallbackTag, "g0-proxy");
  assert.equal(de.strategy.type, "leastLoad");
  assert.equal(de.strategy.settings.expected, 1);
  assert.deepEqual(de.strategy.settings.costs.find((c) => c.match === "^g0-reserve-7$"), { regexp: true, match: "^g0-reserve-7$", value: 7 });

  const byTag = new Map(xray.outbounds.map((o) => [o.tag, o]));
  assert.equal(byTag.size, xray.outbounds.length, "теги не повторяются");
  assert.equal(byTag.get("g0-reserve-3").streamSettings.sockopt.dialerProxy, "g0.hymsk");
  assert.equal(byTag.get("g0-reserve-7").streamSettings.sockopt.dialerProxy, "g0.fragment-out");
  assert.equal(byTag.get("g1-reserve-3").streamSettings.sockopt.dialerProxy, "g1.hymsk");
  assert.ok([...byTag.values()].filter((o) => /^g\d+-/.test(o.tag)).every((o) => o.protocol !== "freedom"),
    "селектор балансировщика не достаёт до freedom");

  const auto = sb.outbounds.find((o) => o.tag === "auto");
  assert.deepEqual(xray.burstObservatory.subjectSelector, ["g0-", "g1-"]);
  assert.deepEqual(xray.burstObservatory.pingConfig, {
    destination: auto.url,
    interval: "30s",
    sampling: 3,
    timeout: "5000ms",
  }, "проверка идёт на URL Ninety, без картинки панели и прямого connectivity");
  assert.equal(profiles[0].balancer.members[0].tag, "proxy", "сборка не трогает объект ноды");
});

test("мост: интервал проверки растёт с числом серверов в подписке", () => {
  const { profiles } = parseXrayConfig(Array.from({ length: 20 }, (_, i) => location(`L${i}`)));
  const { xray } = buildConfig({
    source: { kind: "sub", subscription: { id: "s2" }, nodes: profiles },
    mode: "proxy",
    xray: true,
  });
  assert.equal(xray.routing.balancers.length, 20);
  assert.equal(xray.burstObservatory.pingConfig.interval, "160s", "80 серверов × 2 с");
});

test("битая группа отбраковывается целиком, а не роняет xray", () => {
  const [node] = parseXrayConfig([location("DE")]).profiles;
  const broken = (mutate) => {
    const copy = JSON.parse(JSON.stringify(node));
    mutate(copy.balancer);
    return nodeConfigIssue(copy);
  };
  assert.deepEqual(broken((g) => { g.members[1].streamSettings.sockopt.dialerProxy = "nowhere"; }), { code: "malformed" });
  assert.deepEqual(broken((g) => { g.members[2].tag = "proxy"; }), { code: "malformed" });
  assert.deepEqual(broken((g) => { g.primary = "hymsk"; }), { code: "malformed" });
  assert.deepEqual(broken((g) => { g.candidates.push("fragment-out"); }), { code: "malformed" });
  assert.deepEqual(broken((g) => { g.strategy.type = "chaos"; }), { code: "malformed" });
  assert.deepEqual(broken((g) => { g.members = []; }), { code: "malformed" });
});

function strict(profile, selectedNodeTag = null) {
  return buildConfig({
    source: { kind: "single", profile }, mode: "tun", xray: true,
    runtimePolicy: createStrictPrivacyPolicy({ selectedNodeTag }),
  });
}

function pin(profile, tag) {
  return strictPrivacyCandidates([profile]).find(c => c.value.balancer.primary === tag).tag;
}

test("strict mode requires a real server and builds only that server and its chain", () => {
  const config = location("DE", { hosts: allIpHosts });
  config.routing.balancers[0].strategy.type = "roundRobin";
  const [node] = parseXrayConfig(config).profiles;
  const original = structuredClone(node);
  for (const tag of [null, "proxy", "auto", nodeTag(0, node)]) {
    assert.throws(() => strict(node, tag), { code: "STRICT_PRIVACY_NODE_REQUIRED" });
  }
  assert.throws(() => strict(node, "node-stale"), { code: "STRICT_PRIVACY_NODE_UNAVAILABLE" });
  const choices = strictPrivacyCandidates([node]);
  assert.equal(new Set(choices.map(c => c.tag)).size, 4);
  assert.equal(new Set(choices.map(c => c.value.name)).size, 4);
  for (const { tag, value } of choices) {
    const { xray, runtime, config: sb } = strict(node, tag);
    const target = value.balancer.primary;
    assert.equal(runtime.pinnedNodeTag, tag);
    assert.equal(xray.routing.balancers, undefined);
    assert.equal(xray.burstObservatory, undefined);
    assert.equal(sb.outbounds.some(o => o.type === "urltest" || o.type === "selector"), false);
    assert.equal(xray.routing.rules[0].outboundTag, "g0-" + target);
    assert.equal(xray.outbounds[0].settings.address, target === "bridge" ? allIpHosts.bridge : allIpHosts.main);
    const hop = { "reserve-3": "hymsk", "reserve-7": "fragment-out" }[target];
    assert.deepEqual(xray.outbounds.map(o => o.tag), ["g0-" + target, ...(hop ? ["g0." + hop] : [])]);
    if (hop) assert.equal(xray.outbounds[0].streamSettings.sockopt.dialerProxy, "g0." + hop);
  }
  assert.deepEqual(node, original);
  assert.equal(buildConfig({ profile: node, mode: "proxy", xray: true }).xray.routing.balancers.length, 1);
});

test("strict bootstrap inspects only the chosen chain and excludes ambiguous legacy endpoints", () => {
  const config = location("DE", { hosts: { ...allIpHosts, relay: "relay.example" } });
  config.outbounds[2].streamSettings.xhttpSettings = { extra: { downloadSettings: { address: "download.example" } } };
  config.outbounds[4].settings = { vnext: [allIpHosts.bridge, allIpHosts.relay].map(address => ({ address, port: 443 })) };
  const [node] = parseXrayConfig(config).profiles;
  assert.doesNotThrow(() => strict(node, pin(node, "proxy")));
  for (const tag of ["reserve-3", "reserve-7"]) {
    assert.throws(() => strict(node, pin(node, tag)), { code: "STRICT_PRIVACY_BOOTSTRAP_UNSAFE" });
  }
  assert.ok(!node.balancer.candidates.includes("bridge"));
  assert.throws(() => strict(node, "node-stale"), { code: "STRICT_PRIVACY_NODE_UNAVAILABLE" });
});

test("a strict pin follows a reordered reserve, never a changed relay with the same tag", () => {
  const config = location("DE", { hosts: allIpHosts });
  const parse = () => ({ ...parseXrayConfig(config).profiles[0], id: "local" });
  const tag = pin(parse(), "reserve-3");
  [config.outbounds[1], config.outbounds[2]] = [config.outbounds[2], config.outbounds[1]];
  assert.equal(strict(parse(), tag).xray.outbounds[1].settings.address, allIpHosts.relay);
  config.outbounds.find(o => o.tag === "hymsk").settings.address = "203.0.113.9";
  assert.throws(() => strict(parse(), tag), { code: "STRICT_PRIVACY_NODE_UNAVAILABLE" });
});

test("the strict server list saves a clickable member pin without changing the normal list", async t => {
  const { getActiveSource, saveProfiles, setActiveProfileId, setActiveKind } = await import("/lib/singbox.js");
  const { mountProxiesView, nodesFromSource } = await import("/lib/proxies-view.js");
  const { getRememberedProxySelection } = await import("/lib/proxy-selection.js");
  const [profile] = parseXrayConfig(location("DE", { hosts: allIpHosts })).profiles;
  saveProfiles([{ ...profile, id: "single" }]);
  setActiveProfileId("single");
  setActiveKind("single");
  let enabled = false;
  const handlers = {};
  const screen = { addEventListener(type, cb) { handlers[type] = cb; } };
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  globalThis.document = { querySelector: () => screen, getElementById: () => null, addEventListener() {} };
  let clicked;
  mountProxiesView({ isStrictPrivacy: () => enabled, onRebuildNodeSelected: tag => { clicked = tag; } });
  assert.equal(nodesFromSource().length, 1);
  enabled = true;
  const rows = nodesFromSource();
  assert.equal(rows.length, 4);
  const tag = rows.find(row => row.host === allIpHosts.bridge).clashTag;
  handlers.click({ target: { closest: s => s === ".prox" ? { dataset: { tag } } : null } });
  assert.equal(clicked, tag);
  const source = getActiveSource();
  assert.equal(getRememberedProxySelection(source, { strict: true }), tag);
  assert.equal(strict(source.profile, tag).xray.outbounds[0].settings.address, allIpHosts.bridge);
  enabled = false;
  assert.equal(getRememberedProxySelection(source), null);
  assert.equal(nodesFromSource()[0].clashTag, "proxy");
});

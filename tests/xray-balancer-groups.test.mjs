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
const { buildConfig, needsXrayBridge } = await import("/lib/singbox.js");
const { nodeConfigIssue } = await import("/lib/node-validation.js");
const { preferXrayJson, assignStableNodeIds } = await import("/lib/subscriptions.js");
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

test("строгий режим требует IP у каждого сервера и транзита группы", () => {
  const strict = (profile) => buildConfig({
    source: { kind: "single", profile }, mode: "tun", xray: true,
    runtimePolicy: createStrictPrivacyPolicy({ selectedNodeTag: null }),
  });
  const [ipOnly] = parseXrayConfig([location("DE", { hosts: allIpHosts })]).profiles;
  assert.doesNotThrow(() => strict(ipOnly));
  const [domainRelay] = parseXrayConfig([location("DE", { hosts: { ...allIpHosts, relay: "relay.example" } })]).profiles;
  assert.equal(domainRelay.host, "203.0.113.1");
  assert.throws(() => strict(domainRelay), (err) => err?.code === "STRICT_PRIVACY_BOOTSTRAP_UNSAFE");
});

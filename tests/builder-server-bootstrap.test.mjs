// VPN server addresses and building them into the config: resolving the server address must not
// depend on this same connection, VLESS encryption must not get lost, and
// strict mode must not let through clients that resolve the domain themselves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeNeeds, buildConfig, buildIdleProbe, nodeTag, parseLink } from "/lib/singbox.js";
import { DEFAULT_OPTIONS } from "/lib/options.js";
import { createStrictPrivacyPolicy } from "/lib/strict-privacy-policy.js";
import { nodeConfigIssue } from "/lib/node-validation.js";

const store = new Map();
globalThis.localStorage = {
  get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k), clear: () => store.clear(),
};

const UUID = "11111111-2222-3333-4444-555555555555";
const PBK = "Z84J2IelR9ch3k8VtlVhhs5ycBUlXA7wHBWcBrjqnAw";

const vision = (host, type = "tcp", suffix = "") => parseLink(
  `vless://${UUID}@${host}:8443?type=${type}&security=reality&flow=xtls-rprx-vision${suffix}`
  + `&sni=cover.example&fp=firefox&pbk=${PBK}&sid=00ab&encryption=none`,
);

test("REALITY Vision по IP использует одинаковый мост Xray при подключении и замере", () => {
  const ws = parseLink(`vless://${UUID}@ws.example:443?security=tls&type=ws`);
  const nodes = [vision("192.0.2.1"), ws, vision("[2001:db8::1]", "raw", "-udp443")];
  const rows = nodes.map((node, i) => ({ ...node, clashTag: nodeTag(i, node) }));
  const bridgePorts = { xray: 32000 };
  assert.deepEqual(bridgeNeeds(rows), { xray: 2, naive: 0, trusttunnel: 0 });
  const live = buildConfig({ source: { kind: "sub", nodes }, mode: "tun", xray: true, bridgePorts });
  const idle = buildIdleProbe(rows, DEFAULT_OPTIONS, bridgePorts);
  assert.deepEqual(idle.xray, live.xray);
  for (const [index, row] of [rows[0], rows[2]].entries()) {
    const bridge = idle.outbounds.find(ob => ob.tag === row.clashTag);
    assert.deepEqual(bridge, live.config.outbounds.find(ob => ob.tag === row.clashTag));
    assert.equal(bridge.type, "socks");
    assert.equal(bridge.server, "127.0.0.1");
    assert.equal(bridge.server_port, 32000 + index);
    assert.equal(idle.xray.inbounds[index].port, bridge.server_port);
    const { settings, streamSettings } = idle.xray.outbounds[index];
    assert.deepEqual(settings.vnext, [{
      address: row.host, port: 8443, users: [{ id: UUID, encryption: "none", flow: row.flow }],
    }]);
    assert.equal(streamSettings.network, "raw");
    assert.equal(streamSettings.security, "reality");
    assert.deepEqual(streamSettings.realitySettings, {
      serverName: "cover.example", fingerprint: "firefox", publicKey: PBK, shortId: "00ab",
    });
  }
  assert.equal(idle.outbounds[1].transport.type, "ws");
  assert.equal(live.config.outbounds.find(ob => ob.tag === rows[1].clashTag).transport.type, "ws");
});

test("мост Vision не меняет DNS доменных серверов и остальные транспорты", () => {
  const ip = vision("192.0.2.1");
  const domain = vision("vpn.example");
  assert.equal(bridgeNeeds([
    domain, { ...ip, security: "tls" }, { ...ip, flow: "" }, { ...ip, type: "grpc" },
    { ...ip, proto: "trojan" },
  ]).xray, 0);
  const strict = buildConfig({
    profile: domain, mode: "tun", xray: true,
    runtimePolicy: createStrictPrivacyPolicy({ selectedNodeTag: null }),
  });
  assert.equal(strict.xray, null);
  assert.equal(strict.config.outbounds.find(ob => ob.tag === "proxy").domain_resolver, "dns-direct");
  const standalone = buildConfig({ profile: ip, mode: "proxy" });
  assert.equal(standalone.config.outbounds.find(ob => ob.tag === "proxy").type, "vless");
});

test("идентификатор Vision вне формата Xray не мешает остальным серверам моста", () => {
  const ip = vision("192.0.2.1");
  const ids = [UUID, UUID.replaceAll("-", ""), "я".repeat(15), "я".repeat(16), `{${UUID}}`, "z".repeat(32)];
  const rows = ids.map((uuid, i) => ({ ...ip, uuid, clashTag: `node-${i}` }));
  const probe = buildIdleProbe(rows, DEFAULT_OPTIONS);
  assert.deepEqual(probe.xray.outbounds.map(ob => ob.settings.vnext[0].users[0].id), ids.slice(0, 3));
  assert.deepEqual(probe.outbounds.filter(ob => ob.type === "vless").map(ob => ob.uuid), ids.slice(3));
});

test("«адреса сайтов внутри туннеля»: адрес сервера резолвится прямым DNS, а не через сам сервер", () => {
  const opts = structuredClone(DEFAULT_OPTIONS);
  opts.route.resolveDestination = true;
  const nodes = [
    parseLink(`vless://${UUID}@a.example.com:443?security=tls&sni=a.example.com#A`),
    parseLink("trojan://pw@b.example.com:443?security=tls#B"),
    parseLink(`vless://${UUID}@203.0.113.7:443?security=tls#IP`),
  ].map((n, i) => ({ ...n, stableId: `s${i}` }));
  for (const mode of ["proxy", "systemProxy", "tun"]) {
    const { config } = buildConfig({ source: { kind: "sub", subscription: { id: "x" }, nodes }, mode, options: opts });
    assert.equal(config.route.default_domain_resolver.server, "dns-remote");
    const servers = config.outbounds.filter((o) => o.server && o.server !== "127.0.0.1");
    for (const o of servers) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(o.server)) assert.equal(o.domain_resolver, undefined);
      else assert.equal(o.domain_resolver, "dns-direct", `${mode}: ${o.server}`);
    }
  }
});

test("«адреса сайтов внутри туннеля»: доменный пир WARP резолвится прямым DNS", () => {
  const opts = structuredClone(DEFAULT_OPTIONS);
  opts.route.resolveDestination = true;
  opts.warp.enabled = true;
  opts.warp.mode = "direct";
  const { config } = buildConfig({
    source: null, mode: "proxy", options: opts,
    warpInfo: { private_key: "k", peer_public_key: "p", client_id: "AAAA", local_ipv4: "172.16.0.2" },
  });
  const warp = config.endpoints.find((e) => e.tag === "warp");
  assert.equal(warp.domain_resolver, "dns-direct");
});

test("VLESS с шифрованием на обычном TCP идёт через xray и сохраняет шифрование", () => {
  const p = parseLink(`vless://${UUID}@srv.example.com:443?encryption=mlkem768x25519plus.native.0rtt.AAAA`
    + `&security=reality&pbk=${PBK}&sid=ab&sni=www.example.com&flow=xtls-rprx-vision&type=tcp#ML`);
  assert.equal(nodeConfigIssue(p), null);
  const { config, xray } = buildConfig({ source: { kind: "single", profile: p }, mode: "proxy", options: DEFAULT_OPTIONS, xray: true });
  const ob = config.outbounds.find((o) => o.tag === "proxy");
  assert.equal(ob.type, "socks", "в sing-box остаётся локальный мост");
  const xo = xray.outbounds[0];
  assert.equal(xo.protocol, "vless");
  assert.equal(xo.settings.vnext[0].users[0].encryption, "mlkem768x25519plus.native.0rtt.AAAA");
  assert.equal(xo.streamSettings.network, "raw");
  assert.equal(xo.streamSettings.security, "reality");
});

test("VLESS с шифрованием на неподдержанном мостом транспорте отсеивается с причиной", () => {
  const p = parseLink(`vless://${UUID}@srv.example.com:443?encryption=mlkem768x25519plus.native.0rtt.AAAA&type=ws&security=tls#WS`);
  assert.deepEqual(nodeConfigIssue(p), { code: "encryption" });
});

test("строгий режим отвергает mKCP-ноду с доменом: xray резолвит его сам", () => {
  const p = parseLink(`vless://${UUID}@kcp.example.com:443?type=kcp&headerType=none&security=none#K`);
  assert.throws(() => buildConfig({
    source: { kind: "single", profile: p }, mode: "tun", options: DEFAULT_OPTIONS, xray: true,
    runtimePolicy: createStrictPrivacyPolicy({ selectedNodeTag: null }),
  }), (err) => err?.code === "STRICT_PRIVACY_BOOTSTRAP_UNSAFE");
});

test("TUIC и SS с целиком закодированным логином импортируются", () => {
  const tuic = parseLink(`tuic://${UUID}%3Apw@h.example:443#T`);
  assert.equal(tuic.uuid, UUID);
  assert.equal(tuic.password, "pw");
  const ss = parseLink("ss://aes-256-gcm%3Asecret@s.example:8388#S");
  assert.equal(ss.method, "aes-256-gcm");
  assert.equal(ss.password, "secret");
});

test("закодированный разделитель раньше буквального двоеточия в пароле", () => {
  const ss = parseLink("ss://aes-256-gcm%3Apa:ss@s.example:8388#S");
  assert.equal(ss.method, "aes-256-gcm");
  assert.equal(ss.password, "pa:ss");
  const tuic = parseLink(`tuic://${UUID}%3Ap:w@h.example:443#T`);
  assert.equal(tuic.uuid, UUID);
  assert.equal(tuic.password, "p:w");
  const plain = parseLink(`tuic://${UUID}:p%3Aw@h.example:443#T`);
  assert.equal(plain.password, "p:w");
});

test("xray-мост получает прямой DoH, а UDP и IPv6-скобки не ломают конфиг", () => {
  const p = parseLink(`vless://${UUID}@x.example.com:443?type=xhttp&security=tls&sni=x.example.com#X`);
  const build = (directAddress) => {
    const opts = structuredClone(DEFAULT_OPTIONS);
    opts.dns.directAddress = directAddress;
    return buildConfig({ source: { kind: "single", profile: p }, mode: "proxy", options: opts, xray: true }).xray;
  };
  const doh = build("https://8.8.8.8/dns-query");
  assert.deepEqual(doh.dns, { servers: ["https+local://8.8.8.8/dns-query"] });
  assert.equal(doh.outbounds[0].streamSettings.sockopt.domainStrategy, "UseIP");
  assert.deepEqual(build("https://[2001:4860:4860::8888]/dns-query").dns,
    { servers: ["https+local://[2001:4860:4860::8888]/dns-query"] });
  const udp = build("77.88.8.8");
  assert.equal(udp.dns, undefined, "обычный UDP ушёл бы через прокси-outbound");
  assert.equal(udp.outbounds[0].streamSettings.sockopt, undefined);
});

test("VLESS с неизвестным форматом шифрования отсеивается, а не роняет мост", () => {
  const p = parseLink(`vless://${UUID}@srv.example.com:443?encryption=aes-128-gcm&type=tcp&security=tls#BAD`);
  assert.deepEqual(nodeConfigIssue(p), { code: "encryption" });
});

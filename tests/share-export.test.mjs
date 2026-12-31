// The "sing-box JSON" export produces a self-contained config. Nodes that in
// the app live behind a local socks bridge (xhttp/kcp via xray, naive and
// TrustTunnel via their sidecar clients) can't be reproduced in a standalone config:
// there it would be socks on 127.0.0.1, i.e. for the recipient — their own
// localhost. Such nodes must be weeded out rather than shipped as a placeholder.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis.window || {};
globalThis.localStorage = globalThis.localStorage || {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
};
let copied = "";
// navigator in Node is getter-only, so we replace the property, not the object.
Object.defineProperty(globalThis.navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text) => { copied = text; } },
});
globalThis.document = globalThis.document || {
  addEventListener() {}, removeEventListener() {},
};

const { copyOpenvpnConf, exportSingboxJson } = await import("/lib/share.js");
const { parseVless } = await import("/lib/singbox.js");

const vless = parseVless("vless://uuid@ok.example:443?security=tls&sni=ok.example");
const naive = {
  proto: "naive", host: "n.example", port: 443,
  username: "u", password: "p", scheme: "https",
};
const trusttunnel = {
  proto: "trusttunnel", hostname: "tt.example",
  addresses: ["1.2.3.4:443"], username: "u", password: "p",
};

const collect = async (source) => {
  const toasts = [];
  copied = "";
  await exportSingboxJson(source, (msg, kind) => toasts.push({ msg, kind }));
  return { toasts, copied };
};

test("standalone export cannot drop required VLESS encryption", async () => {
  const encrypted = parseVless("vless://uuid@encrypted.example:443?security=tls&type=tcp&encryption=mlkem768x25519plus.native.0rtt.AAAA");
  const only = await collect({ kind: "single", profile: encrypted });
  assert.equal(only.copied, "");
  assert.equal(only.toasts.at(-1)?.kind, "error");
  const mixed = await collect({ kind: "sub", nodes: [encrypted, vless] });
  assert.equal(JSON.parse(mixed.copied).outbounds.find(o => o.tag === "proxy").server, "ok.example");
  assert.ok(!mixed.copied.includes("encrypted.example"));
  assert.equal(mixed.toasts.at(-1)?.kind, "success");
});

test("подписка: sidecar-ноды не попадают в экспорт", async () => {
  const { toasts, copied: json } = await collect({
    kind: "sub",
    subscription: { name: "S" },
    nodes: [vless, naive, trusttunnel],
  });
  assert.equal(toasts.at(-1)?.kind, "success");
  const config = JSON.parse(json);
  const servers = config.outbounds.map((o) => o.server).filter(Boolean);
  assert.ok(servers.includes("ok.example"));
  for (const local of servers) {
    assert.notEqual(local, "127.0.0.1", `в экспорт уехал локальный мост: ${json.slice(0, 200)}`);
  }
});

test("одиночный naive-профиль экспортировать нечего — ошибка, а не заглушка", async () => {
  const { toasts, copied: json } = await collect({ kind: "single", profile: naive });
  assert.equal(json, "", "конфиг не должен уходить в буфер");
  assert.equal(toasts.at(-1)?.kind, "error");
});

test("одиночный TrustTunnel-профиль тоже отсеивается", async () => {
  const { toasts, copied: json } = await collect({ kind: "single", profile: trusttunnel });
  assert.equal(json, "");
  assert.equal(toasts.at(-1)?.kind, "error");
});

test("copy .ovpn копирует исходный текст без потери комментариев провайдера", async () => {
  const original = "# Provider VPN\r\nclient\r\nremote vpn.example 1194\r\n";
  const toasts = [];
  copied = "";
  await copyOpenvpnConf({ proto: "openvpn", ovpn: original }, (msg, kind) => toasts.push({ msg, kind }));
  assert.equal(copied, original);
  assert.equal(toasts.at(-1)?.kind, "success");
});

test("copy .ovpn не выдаёт чужой протокол за OpenVPN", async () => {
  const toasts = [];
  copied = "";
  await copyOpenvpnConf(vless, (msg, kind) => toasts.push({ msg, kind }));
  assert.equal(copied, "");
  assert.equal(toasts.at(-1)?.kind, "error");
});

// Pipe the bridge built from synthetic profiles into the pinned Xray's config check.
import assert from "node:assert/strict";
import { DEFAULT_OPTIONS } from "/lib/options.js";
import { buildConfig, buildIdleProbe, nodeTag, parseLink } from "/lib/singbox.js";
import { parseXrayConfig } from "/lib/xray-config-import.js";

const id = "11111111-2222-4333-8444-555555555555";
const key = Buffer.alloc(32, 7).toString("base64url");
const vision = parseLink(`vless://${id}@192.0.2.1:443?security=reality&flow=xtls-rprx-vision`
  + `&sni=cover.example&fp=firefox&pbk=${key}&sid=00ab`);
const trojan = parseLink("trojan://demo@server.example:443?type=xhttp&security=tls");
const group = parseXrayConfig({
  remarks: "Example",
  outbounds: [
    {
      protocol: "vless", tag: "proxy",
      settings: { vnext: [{ address: "one.example", port: 443, users: [{ id, encryption: "none" }] }] },
      streamSettings: { network: "tcp", security: "tls", sockopt: { dialerProxy: "relay" } },
    },
    {
      protocol: "shadowsocks", tag: "relay",
      settings: { servers: [{ address: "relay.example", port: 443, method: "aes-256-gcm", password: "demo" }] },
    },
    {
      protocol: "vmess", tag: "proxy-backup",
      settings: { vnext: [{ address: "two.example", port: 443, users: [{ id, security: "auto" }] }] },
    },
  ],
  routing: {
    balancers: [{ tag: "auto", selector: ["proxy"], strategy: { type: "leastLoad" } }],
    rules: [{ type: "field", network: "tcp,udp", balancerTag: "auto" }],
  },
});
const nodes = [vision, trojan, ...group.profiles];
const { xray } = buildConfig({ source: { kind: "sub", nodes }, mode: "proxy", xray: true });
assert.equal(xray.routing.balancers.length, 1);
assert.equal(xray.outbounds.length, 5);
const rows = nodes.map((node, i) => ({ ...node, clashTag: nodeTag(i, node) }));
assert.deepEqual(buildIdleProbe(rows, DEFAULT_OPTIONS).xray, xray);
process.stdout.write(JSON.stringify(xray));

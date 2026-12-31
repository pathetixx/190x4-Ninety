import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis.window || {};

const { snapshotMatchesSource, snapshotCanSelectTag } = await import("/lib/proxies-view.js");

const nodesB = [
  { clashTag: "node-0-b" },
  { clashTag: "node-1-b" },
];

function snapshot(tags) {
  const all = ["auto", ...tags];
  return {
    proxies: Object.fromEntries([
      ["proxy", { type: "Selector", all, now: "auto" }],
      ["auto", { type: "Balancer", now: tags[0] }],
      ...tags.map(tag => [tag, { type: "VLESS", history: [] }]),
    ]),
  };
}

test("stale snapshot A не готов для источника B и запрещает PUT", () => {
  const stale = snapshot(["node-0-a", "node-1-a"]);
  assert.equal(snapshotMatchesSource(stale, nodesB), false);
  assert.equal(snapshotCanSelectTag(stale, nodesB, "node-0-b"), false);
});

test("snapshot B готов только с Selector, служебными outbound и всеми node tags", () => {
  const ready = snapshot(nodesB.map(n => n.clashTag));
  assert.equal(snapshotMatchesSource(ready, nodesB), true);
  assert.equal(snapshotCanSelectTag(ready, nodesB, "node-1-b"), true);

  delete ready.proxies.auto;
  assert.equal(snapshotMatchesSource(ready, nodesB), false);
});

test("topology accepts a bounded set of sidecars, but still requires all native servers", () => {
  const clients = Array.from({ length: 17 }, (_, i) => ({ proto: "naive", clashTag: "n-" + i }));
  const nodes = [...nodesB, ...clients];
  const data = snapshot(nodes.filter(node => node !== clients[0]).map(n => n.clashTag));
  assert.equal(snapshotMatchesSource(data, nodes), true);
  assert.equal(snapshotCanSelectTag(data, nodes, "n-0"), false);
  assert.equal(snapshotCanSelectTag(data, nodes, "n-16"), true);
  assert.equal(snapshotCanSelectTag(data, nodes, "node-0-b"), true);
  delete data.proxies["node-1-b"];
  assert.equal(snapshotMatchesSource(data, nodes), false);
});

test("single-node outbound готов без Selector, но ручной Selector update запрещён", () => {
  const nodes = [{ clashTag: "proxy" }];
  const data = { proxies: { proxy: { type: "VLESS", history: [] } } };
  assert.equal(snapshotMatchesSource(data, nodes), true);
  assert.equal(snapshotCanSelectTag(data, nodes, "proxy"), false);
});

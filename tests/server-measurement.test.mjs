import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_OPTIONS } from "/lib/options.js";
import { buildIdleProbe, buildConfig, nodeTag } from "/lib/singbox.js";
import { measureServers, measurementMode } from "/lib/server-measurement.js";

const idle = { state: "idle", desired: "idle", session: null, idleReady: true };
const single = { id: "a", proto: "socks", host: "a.invalid", port: 1080, clashTag: "proxy" };
const rows = count => Array.from({ length: count }, (_, i) => ({
  ...single, id: String(i), host: "server-" + i + ".invalid", clashTag: "node-" + i,
}));
const base = {
  nodes: [single], connection: idle, options: DEFAULT_OPTIONS,
  timeoutMs: 4000, id: "run", current: () => true, onResults: () => {},
};

test("only explicit clean idle permits starting a temporary core", async () => {
  const calls = [];
  for (const change of [
    { state: "connecting" }, { state: "disconnecting" }, { state: "cleanup_error" },
    { state: "connected" }, { desired: "connected" }, { session: {} },
    { strict: true }, { strictRuntime: true }, { guarded: true }, { idleReady: false },
  ]) {
    const connection = { ...idle, ...change };
    assert.equal(measurementMode(connection), null);
    assert.equal(await measureServers({ ...base, connection, invoke: cmd => calls.push(cmd) }), null);
  }
  assert.deepEqual(calls, []);
  assert.throws(() => buildIdleProbe([single], { ...DEFAULT_OPTIONS, privacy: { strictTunnel: true } }));
});

test("one subscription row keeps its transport and tag without any unrelated nodes or user inbounds", () => {
  const options = structuredClone(DEFAULT_OPTIONS);
  options.inbound.allowConnectionFromLan = true;
  options.urlTest.connectionTestUrl = "https://probe.invalid/check";
  const nodes = rows(2);
  const { config } = buildConfig({ source: { kind: "sub", nodes }, mode: "tun", options });
  const tag = nodeTag(1, nodes[1]);
  const spec = buildIdleProbe([{ ...nodes[1], clashTag: tag }], options);
  assert.equal(spec.url, options.urlTest.connectionTestUrl);
  assert.equal(spec.outbounds.length, 1);
  assert.deepEqual(spec.outbounds[0], {
    ...config.outbounds.find(o => o.tag === tag), domain_resolver: "dns-direct",
  });
  assert.equal(spec.xray, null);
  assert.deepEqual(spec.sidecars, []);
  for (const key of ["inbounds", "route", "experimental", "cache_file"]) assert.ok(!(key in spec));
});

test("bounded idle batches deduplicate tags and count only the current valid answers", async () => {
  const nodes = rows(25);
  const calls = [], progress = [];
  const summary = await measureServers({
    ...base, nodes: [...nodes, nodes[0]],
    invoke: async (cmd, { spec }) => {
      calls.push([cmd, spec.outbounds.length]);
      return { "node-0": 45, "node-1": 65535, "node-2": 0, "node-24": 31, extra: 42 };
    },
    onResults: (_, step) => progress.push(step),
  });
  assert.deepEqual(calls, [["measure_idle_servers", 24], ["measure_idle_servers", 1]]);
  assert.deepEqual(progress, [{ done: 24, alive: 1, total: 25 }, { done: 25, alive: 2, total: 25 }]);
  assert.deepEqual(summary, { alive: 2, total: 25, skipped: 0 });
});

test("one rejected config does not hide the rest of the batch or the next server", async () => {
  const results = [];
  const summary = await measureServers({
    ...base, nodes: rows(25),
    invoke: async (_, { spec }) => {
      if (spec.outbounds.some(o => o.tag === "node-3")) throw "probe_rejected";
      return Object.fromEntries(spec.outbounds.map(o => [o.tag, 34]));
    },
    onResults: part => results.push(...part),
  });
  assert.deepEqual(summary, { alive: 24, total: 25, skipped: 1 });
  assert.deepEqual(results.filter(row => row.delay === null), [{ tag: "node-3", delay: null }]);
  assert.equal(results.at(-1).tag, "node-24");
});

test("retry budget is shared, and refused or cancelled checks cannot trigger retries", async () => {
  let calls = 0;
  const summary = await measureServers({
    ...base, nodes: rows(48), invoke: async () => { calls++; throw "probe_rejected"; },
  });
  assert.deepEqual(summary, { alive: 0, total: 48, skipped: 48 });
  assert.ok(calls <= 18);
  calls = 0;
  await assert.rejects(measureServers({
    ...base, nodes: rows(25), invoke: async () => { calls++; throw "probe_unavailable"; },
  }), error => error === "probe_unavailable");
  assert.equal(calls, 1);
});

test("bridges use planned loopback ports and cancellation during planning starts nothing", async () => {
  const nodes = rows(5).map(node => ({ ...node, proto: "naive" }));
  const counts = [];
  const invoke = async (cmd, args) => {
    if (cmd === "plan_bridge_ports") return { naive: 32000 };
    const { spec } = args;
    counts.push(spec.sidecars.length);
    assert.equal(spec.outbounds[0].server, "127.0.0.1");
    assert.equal(spec.outbounds[0].server_port, 32000);
    assert.equal(spec.sidecars[0].port, 32000);
    return {};
  };
  await measureServers({ ...base, nodes, invoke });
  assert.deepEqual(counts, [4, 1]);
  let active = true;
  const calls = [];
  await measureServers({
    ...base, nodes, current: () => active,
    invoke: async cmd => { calls.push(cmd); active = false; },
  });
  assert.deepEqual(calls, ["plan_bridge_ports"]);
});

test("a delayed idle reply after a source switch cannot update results or start more batches", async () => {
  const events = [];
  let active = true;
  const result = await measureServers({
    ...base, nodes: rows(30), current: () => active,
    invoke: async cmd => { events.push(cmd); active = false; return { "node-0": 35 }; },
    onResults: () => events.push("published"),
  });
  assert.equal(result, null);
  assert.deepEqual(events, ["measure_idle_servers"]);
});

test("a live session uses its captured identity even on failures and never falls back to direct", async () => {
  const session = { processGeneration: 5 };
  const connection = { state: "connected", desired: "connected", session };
  const tokens = [];
  const result = await measureServers({
    ...base, nodes: rows(3), connection,
    invoke: () => assert.fail("unexpected idle command"),
    testNode: async (tag, { token }) => {
      tokens.push(token);
      if (tag === "node-0") throw new Error("timeout");
      return { delay: tag === "node-1" ? 57 : 65535 };
    },
  });
  assert.deepEqual(tokens, [session, session, session]);
  assert.deepEqual(result, { alive: 1, total: 3, skipped: 0 });
  assert.deepEqual(await measureServers({
    ...base, connection, testNode: async () => { throw new Error("core stopped"); },
  }), { alive: 0, total: 1, skipped: 0 });
});

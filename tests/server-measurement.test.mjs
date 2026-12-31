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
  // A missing entry is untested. Explicit timeouts (0 and 65535) are answers
  // from the engine and count towards completed checks.
  assert.deepEqual(summary, { alive: 2, total: 25, skipped: 21 });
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

test("issue 6: clustered and scattered rejections do not hide healthy neighbours", async () => {
  for (const bad of [
    [4, 34, 71],
    [0, 24, 48, 72, 96, 120, 144, 168, 192],
    [0, 6, 12, 18],
    [0, 1, 2, 3, 4, 5, 6, 7, 8],
    [0, 2, 4, 6, 8, 10, 12, 14, 16],
  ]) {
    const invalid = new Set(bad.map(i => "node-" + i));
    const samples = [];
    const result = await measureServers({
      ...base, nodes: rows(200), retryUnanswered: true,
      invoke: async (_, { spec }) => {
        if (spec.outbounds.some(o => invalid.has(o.tag))) throw "probe_rejected";
        return Object.fromEntries(spec.outbounds.map(o => [o.tag, 73]));
      },
      onResults: part => samples.push(...part),
    });
    assert.deepEqual(result, { alive: 200 - bad.length, total: 200, skipped: bad.length });
    assert.equal(samples.length, 200);
    assert.deepEqual(new Set(samples.filter(s => s.delay === null).map(s => s.tag)), invalid);
  }
});

test("consecutive engine failures stay bounded per batch and unrelated batches still run", async () => {
  let calls = 0;
  const summary = await measureServers({
    ...base, nodes: rows(49), retryUnanswered: true,
    invoke: async (_, { spec }) => {
      calls++;
      if (spec.outbounds[0].tag === "node-48") return { "node-48": 81 };
      throw "probe_rejected";
    },
  });
  assert.deepEqual(summary, { alive: 1, total: 49, skipped: 48 });
  assert.ok(calls <= 18);
  calls = 0;
  await assert.rejects(measureServers({
    ...base, nodes: rows(25), invoke: async () => { calls++; throw "probe_unavailable"; },
  }), error => error === "probe_unavailable");
  assert.equal(calls, 1);
});

test("a second pass retries only timeouts, in smaller batches, with one final sample per tag", async () => {
  const calls = [], progress = [], samples = [];
  const summary = await measureServers({
    ...base, nodes: rows(24), retryUnanswered: true,
    invoke: async (_, { spec }) => {
      const tags = spec.outbounds.map(o => o.tag);
      calls.push(tags);
      if (calls.length === 1) {
        return Object.fromEntries(tags.slice(0, -1).map((tag, i) => [tag, i === 0 ? 50 : i === 1 ? 65535 : 0]));
      }
      return Object.fromEntries(tags.map(tag => [tag, tag === "node-2" ? 0 : 72]));
    },
    onResults(part, step) {
      samples.push(...part);
      progress.push(step);
    },
  });
  assert.deepEqual(calls.map(c => c.length), [24, 8, 8, 6]);
  assert.deepEqual(calls.slice(1).flat(), calls[0].slice(1, -1));
  assert.deepEqual(progress.map(p => [p.done, p.retryTotal]), [[24, undefined], [0, 22], [8, 22], [16, 22], [22, 22]]);
  assert.deepEqual(summary, { alive: 22, total: 24, skipped: 1 });
  assert.equal(samples.length, 24);
  assert.equal(new Set(samples.map(s => s.tag)).size, 24);
  assert.deepEqual(samples.filter(s => s.delay === 0), [{ tag: "node-2", delay: 0 }]);
  assert.deepEqual(samples.filter(s => s.delay === null), [{ tag: "node-23", delay: null }]);
});

test("issue 6: only failed probes switch targets, keeping one result and the real failure category", async () => {
  const calls = [], results = [];
  const options = structuredClone(DEFAULT_OPTIONS);
  const primary = "https://www.gstatic.com/generate_204";
  const backup = "https://cp.cloudflare.com/generate_204";
  const summary = await measureServers({
    ...base, options, retryUnanswered: true, nodes: rows(5),
    invoke: async (_, { spec }) => {
      const tags = spec.outbounds.map(o => o.tag);
      calls.push([spec.url, ...tags]);
      return Object.fromEntries(tags.filter(tag => tag !== "node-4").map(tag => {
        if (tag === "node-0") return [tag, { delay: 34 }];
        if (tag === "node-1" && spec.url === backup) return [tag, { delay: 55 }];
        return [tag, { delay: 0, failure: tag === "node-2" ? "timeout" : "connection" }];
      }));
    },
    onResults: batch => results.push(...batch),
  });
  assert.deepEqual(calls, [
    [primary, "node-0", "node-1", "node-2", "node-3", "node-4"],
    [backup, "node-1", "node-2"], [backup, "node-3"],
  ]);
  assert.deepEqual(results, [
    { tag: "node-0", delay: 34 }, { tag: "node-4", delay: null },
    { tag: "node-1", delay: 55, issue: "fallback" },
    { tag: "node-2", delay: 0, issue: "timeout" },
    { tag: "node-3", delay: 0, issue: "connection" },
  ]);
  assert.equal(options.urlTest.connectionTestUrl, primary);
  assert.deepEqual(summary, { alive: 2, total: 5, skipped: 1 });
});

test("a live single check falls back on the same session and keeps a custom primary intact", async () => {
  const session = { processGeneration: 8 };
  const options = structuredClone(DEFAULT_OPTIONS);
  const custom = "https://my-test.example/ok";
  options.urlTest.connectionTestUrl = custom;
  const calls = [], results = [];
  const summary = await measureServers({
    ...base, options, retryUnanswered: true, connection: { state: "connected", session },
    testNode: async (tag, { url, token }) => {
      assert.equal(token, session);
      assert.equal(tag, "proxy");
      calls.push(url);
      return url === custom ? { delay: 0, failure: "timeout" } : { delay: 72 };
    },
    onResults: batch => results.push(...batch),
  });
  assert.equal(options.urlTest.connectionTestUrl, custom);
  assert.deepEqual(calls, [custom, DEFAULT_OPTIONS.urlTest.connectionTestUrl]);
  assert.deepEqual(results, [{ tag: "proxy", delay: 72, issue: "fallback" }]);
  assert.deepEqual(summary, { alive: 1, total: 1, skipped: 0 });
});

test("a controller fault skips the server and a rejected retry keeps the original diagnosis", async () => {
  const results = [];
  const connection = { state: "connected", session: {} };
  let calls = 0;
  await measureServers({
    ...base, nodes: rows(2), connection, retryUnanswered: true,
    testNode: async (tag, { url }) => {
      calls++;
      if (tag === "node-0" && url === DEFAULT_OPTIONS.urlTest.connectionTestUrl) {
        return { delay: 0, failure: "timeout" };
      }
      throw Object.assign(new Error("not ready"), { code: "CLASH_API_ERROR" });
    },
    onResults: batch => results.push(...batch),
  });
  assert.equal(calls, 3);
  assert.deepEqual(results, [{ tag: "node-1", delay: null }, { tag: "node-0", delay: 0, issue: "timeout" }]);
});

test("a check with retries disabled runs once and cancellation between passes prevents a restart", async () => {
  let calls = 0, active = true;
  const invoke = async () => { calls++; return { proxy: 0 }; };
  assert.deepEqual(await measureServers({ ...base, invoke }), { alive: 0, total: 1, skipped: 0 });
  assert.equal(calls, 1);
  assert.equal(await measureServers({
    ...base, invoke, retryUnanswered: true, current: () => active,
    onResults: (_, step) => { if (step.retryTotal) active = false; },
  }), null);
  assert.equal(calls, 2);
});

test("a retry startup rejection preserves the first no-reply result", async () => {
  let calls = 0;
  const samples = [];
  const summary = await measureServers({
    ...base, retryUnanswered: true,
    invoke: async () => {
      if (++calls === 1) return { proxy: 0 };
      throw "probe_rejected";
    },
    onResults: part => samples.push(...part),
  });
  assert.equal(calls, 2);
  assert.deepEqual(samples, [{ tag: "proxy", delay: 0 }]);
  assert.deepEqual(summary, { alive: 0, total: 1, skipped: 0 });
});

test("the connected retry uses fewer live workers and keeps the original session", async () => {
  const session = { processGeneration: 6 };
  const seen = new Set();
  let workers = 0, maxRetry = 0;
  const result = await measureServers({
    ...base, nodes: rows(24), retryUnanswered: true,
    connection: { state: "connected", session },
    invoke: () => assert.fail("unexpected idle command"),
    testNode: async (tag, { token }) => {
      assert.equal(token, session);
      if (!seen.has(tag)) {
        seen.add(tag);
        return { delay: tag === "node-1" ? 23 : 0 };
      }
      assert.notEqual(tag, "node-1");
      maxRetry = Math.max(maxRetry, ++workers);
      await Promise.resolve();
      workers--;
      return { delay: 44 };
    },
  });
  assert.deepEqual(result, { alive: 24, total: 24, skipped: 0 });
  assert.equal(maxRetry, 8);
});

test("incomplete or failed live port allocation never starts a probe", async () => {
  const nodes = rows(1).map(node => ({ ...node, proto: "naive" }));
  for (const plan of [null, [], { xray: 31100 }, new Error("unavailable")]) {
    const calls = [];
    await assert.rejects(measureServers({
      ...base, nodes,
      invoke: async command => {
        calls.push(command);
        if (plan instanceof Error) throw plan;
        return plan;
      },
    }));
    assert.deepEqual(calls, ["plan_bridge_ports"]);
  }
});

test("bridges use planned loopback ports and cancellation during planning starts nothing", async () => {
  const nodes = rows(5).map(node => ({ ...node, proto: "naive" }));
  const counts = [];
  const invoke = async (cmd, args) => {
    if (cmd === "plan_bridge_ports") {
      assert.ok(args.needs.reserved.includes(DEFAULT_OPTIONS.inbound.mixedPort));
      assert.ok(args.needs.reserved.includes(DEFAULT_OPTIONS.experimental.clashApiPort));
      return { naive: 32000 };
    }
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

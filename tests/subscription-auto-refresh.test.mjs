import { test } from "node:test";
import assert from "node:assert/strict";

const storage = new Map();
globalThis.localStorage = {
  get length() { return storage.size; },
  key: i => [...storage.keys()][i] ?? null,
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
};
let fetchPanel;
globalThis.window = { __TAURI__: { core: { invoke: async (cmd, args) => {
  if (cmd === "fetch_subscription") return fetchPanel(args);
  return null;
} } } };

const { createNetworkIntentArbiter } = await import("/lib/network-intent.js");
const { createSubscriptionAutoRefresh } = await import("/lib/subscription-auto-refresh.js");
const { loadOptions, saveOptions } = await import("/lib/options.js");
const {
  loadSubscriptions, refreshSubscription, saveSubscriptions, setSubscriptionProxy, XRAY_JSON_DECISION_VERSION,
} = await import("/lib/subscriptions.js");

const PROXY = "http://127.0.0.1:2080";
const response = { status: 200, body: "vless://11111111-2222-3333-4444-555555555555@node.example:443?security=tls" };

async function fixture(ctx, ids = ["one"]) {
  storage.clear();
  await saveSubscriptions(ids.map(id => ({
    id, url: "https://panel.example/" + id, profiles: [], lastUpdate: 1,
    xrayJson: { use: false, v: XRAY_JSON_DECISION_VERSION, checkedAt: Date.now() },
  })));
  const intent = createNetworkIntentArbiter("connected");
  const net = { state: "idle", idleReady: true, session: null, strict: false, strictRuntime: false };
  const calls = [];
  const hooks = {};
  const proxy = () => net.state === "connected" && net.session ? PROXY : null;
  setSubscriptionProxy(proxy);
  ctx.after(() => setSubscriptionProxy(null));
  fetchPanel = async ({ url, proxy }) => {
    calls.push([new URL(url).pathname.slice(1), proxy]);
    return hooks.fetch ? hooks.fetch() : response;
  };
  const auto = createSubscriptionAutoRefresh({
    getConnection: () => ({ ...net, desired: intent.desired(), epoch: intent.epoch() }),
    loadSubscriptions,
    refresh: async (id, opts) => {
      await hooks.queued?.();
      const result = await refreshSubscription(id, opts);
      hooks.afterSave?.(id);
      return result;
    },
    onRefreshed: () => {},
  });
  function connect() {
    intent.begin("connected");
    Object.assign(net, { state: "connected", session: {}, strictRuntime: net.strict });
    return auto.onConnected();
  }
  return { auto, intent, net, calls, hooks, connect };
}

test("a stopped core, cleanup and reconnect defer repeated ticks until one confirmed VPN session", async ctx => {
  const { auto, net, calls, connect } = await fixture(ctx);
  for (const state of ["disconnecting", "idle", "cleanup_error", "connecting", "connected"]) {
    net.state = state;
    await auto.tick();
    await auto.onConnected();
  }
  assert.deepEqual(calls, []);
  await connect();
  await auto.onConnected();
  await auto.tick();
  assert.deepEqual(calls, [["one", PROXY]]);
  assert.ok(loadSubscriptions()[0].lastUpdate > 1);
});

test("only a regular tick in confirmed intentional idle can start directly", async ctx => {
  const { auto, intent, net, calls } = await fixture(ctx);
  await auto.tick();
  intent.begin("idle");
  net.idleReady = false;
  await auto.tick();
  net.idleReady = true;
  await auto.onConnected();
  assert.deepEqual(calls, []);
  await auto.tick();
  assert.deepEqual(calls, [["one", null]]);
});

test("a direct job waiting in the mutation queue cannot outlive a change of network intent", async ctx => {
  const { auto, intent, calls, hooks, connect } = await fixture(ctx);
  intent.begin("idle");
  hooks.queued = () => intent.begin("connected");
  await auto.tick();
  assert.deepEqual(calls, []);
  delete hooks.queued;
  await connect();
  assert.deepEqual(calls, [["one", PROXY]]);
});

test("recovery rechecks manual refresh, disabled updates, deletion and panel intervals", async ctx => {
  const { auto, calls, connect } = await fixture(ctx, ["manual", "disabled", "deleted", "recent", "later", "due"]);
  await auto.tick();
  const [manual, disabled, , recent, later, due] = loadSubscriptions();
  const twoHoursAgo = Date.now() - 2 * 3600_000;
  await saveSubscriptions([
    { ...manual, lastUpdate: Date.now() },
    { ...disabled, autoUpdate: false },
    { ...recent, lastUpdate: twoHoursAgo },
    { ...later, lastUpdate: twoHoursAgo, updateIntervalHours: 3 },
    { ...due, lastUpdate: twoHoursAgo, updateIntervalHours: 1 },
  ]);
  await connect();
  assert.deepEqual(calls, [["due", PROXY]]);
});

test("a late response from a dead session cannot commit after recovery on the same proxy port", async ctx => {
  const { auto, calls, connect, hooks } = await fixture(ctx);
  await connect();
  hooks.fetch = () => {
    delete hooks.fetch;
    void connect();
    return { ...response, total: 17 };
  };
  await auto.tick();
  assert.deepEqual(calls, [["one", PROXY], ["one", PROXY]]);
  assert.notEqual(loadSubscriptions()[0].total, 17);
});

test("an active source reconnect during a batch resumes just the remaining subscriptions", async ctx => {
  const { auto, calls, connect, hooks } = await fixture(ctx, ["active", "other"]);
  await connect();
  hooks.afterSave = id => { if (id === "active") void connect(); };
  await auto.tick();
  assert.deepEqual(calls, [["active", PROXY], ["other", PROXY]]);
});

test("strict refresh still needs a timer tick on the original verified strict session", async ctx => {
  const { auto, net, intent, calls, connect, hooks } = await fixture(ctx);
  net.strict = true;
  intent.begin("idle");
  await auto.tick();
  intent.begin("connected");
  Object.assign(net, { state: "connected", session: {} });
  await auto.tick();
  await connect();
  assert.deepEqual(calls, []);
  hooks.queued = () => {
    delete hooks.queued;
    void connect();
  };
  await auto.tick();
  assert.deepEqual(calls, []);
  await auto.tick();
  assert.deepEqual(calls, [["one", PROXY]]);
});

test("a core can stop accepting requests before the watchdog reports its death", async ctx => {
  const { auto, calls, hooks, connect } = await fixture(ctx, ["lost", "healthy"]);
  ctx.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  await connect();
  hooks.fetch = () => {
    if (calls.length <= 2) throw "[[subs.err.fetchTunnel]]";
    return response;
  };
  await auto.tick();
  assert.deepEqual(calls, [["lost", PROXY], ["lost", PROXY], ["healthy", PROXY]]);
  await connect();
  assert.deepEqual(calls.slice(3), [["lost", PROXY]]);
});

test("panel errors wait for the next scheduled tick and never trigger a reconnect retry", async ctx => {
  const { auto, calls, hooks, connect } = await fixture(ctx);
  await connect();
  hooks.fetch = () => ({ status: 429, body: "" });
  await auto.tick();
  await connect();
  assert.deepEqual(calls, [["one", PROXY]]);
  delete hooks.fetch;
  await auto.tick();
  assert.deepEqual(calls, [["one", PROXY], ["one", PROXY]]);
});

test("opt-in for a manual direct retry cannot move a background request outside the VPN", async ctx => {
  const { auto, calls, hooks, connect } = await fixture(ctx);
  const options = loadOptions();
  options.general.allowDirectSubscriptionFallback = true;
  saveOptions(options);
  ctx.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  await connect();
  hooks.fetch = () => {
    delete hooks.fetch;
    throw "[[subs.err.fetchTunnel]]";
  };
  await auto.tick();
  assert.deepEqual(calls, [["one", PROXY], ["one", PROXY]]);
});

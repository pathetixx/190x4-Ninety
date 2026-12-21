// A refresh that got no answer from the panel (timeout, dead tunnel, overloaded
// panel) decides nothing: a JSON subscription stays on JSON instead of falling to
// links that can't reach its servers, and the error names the real cause.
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

let invokeHandler = async () => { throw new Error("invoke handler is not configured"); };
const diagnostics = [];
globalThis.localStorage = makeStorage();
globalThis.window = {
  localStorage: globalThis.localStorage,
  __TAURI__: { core: { invoke: async (cmd, args) => {
    if (cmd === "record_frontend_runtime_event") return diagnostics.push(args);
    return invokeHandler(cmd, args);
  } } },
};

const { t } = await import("/lib/i18n/index.js");
const { loadOptions, saveOptions } = await import("/lib/options.js");
const {
  XRAY_JSON_FORMAT,
  XRAY_JSON_RECHECK_MS,
  addSubscriptionFromUrl,
  loadSubscriptions,
  refreshAllSubscriptions,
  refreshSubscription,
  saveSubscriptions,
  setSubscriptionProxy,
  setSubscriptionTunnelTransit,
  subscriptionTunnelActive,
} = await import("/lib/subscriptions.js");

const UUID = "89b3cbba-e6ac-485a-9481-976a0415eab9";
const PBK = "Q2nbIiYrQ0dNVWdlT1VJ0iIdSFdwY0xEb3dCVWRGQ3Q";

const outbound = (host, finalmask) => ({
  tag: "proxy",
  protocol: "vless",
  settings: { address: host, port: 443, id: UUID, encryption: "none", flow: "xtls-rprx-vision" },
  streamSettings: {
    network: "tcp",
    security: "reality",
    realitySettings: { serverName: host, fingerprint: "firefox", publicKey: PBK, shortId: "abcd" },
    ...(finalmask ? { finalmask } : {}),
  },
});
const config = (remarks, out) => ({
  remarks,
  outbounds: [out, { tag: "direct", protocol: "freedom" }],
  routing: { rules: [] },
});

const LINKS = `vless://${UUID}@de.example:443?security=reality&type=tcp&pbk=${PBK}&sid=abcd&sni=de.example&flow=xtls-rprx-vision#DE`;
// The mask exists only in JSON, so the panel's JSON wins over its links.
const JSON_BODY = JSON.stringify([
  config("DE", outbound("de.example", { tcp: [{ type: "header-custom", settings: {} }] })),
]);

// Calls by format; `json`/`links` answer with a body, a status or a thrown backend token.
function panel({ json = JSON_BODY, links = LINKS } = {}) {
  const calls = [];
  invokeHandler = async (cmd, args) => {
    assert.equal(cmd, "fetch_subscription");
    const format = args.format || "links";
    calls.push({ format, proxy: args.proxy });
    const answer = format === XRAY_JSON_FORMAT ? json : links;
    if (answer && typeof answer === "object") {
      if (answer.throw) throw answer.throw;
      return { status: answer.status, body: "" };
    }
    return { status: 200, body: format === XRAY_JSON_FORMAT ? answer : Buffer.from(answer).toString("base64") };
  };
  return calls;
}

test("HTTP consent precedes the first request and covers only the approved URL", async () => {
  globalThis.localStorage = makeStorage();
  const url = "http://panel.example/sub";
  const calls = panel();
  const decline = async ({ title }) => {
    assert.equal(title, "panel.example");
    return false;
  };
  await assert.rejects(addSubscriptionFromUrl(url, "", null, { hwid: true, confirmHttp: decline }),
    { code: "http_consent_required" });
  await saveSubscriptions([{ id: "legacy", url, profiles: [] }]);
  await assert.rejects(refreshSubscription("legacy"), { code: "http_consent_required" });
  assert.equal(calls.length, 0);
  await refreshSubscription("legacy", { confirmHttp: async () => true });
  assert.ok(calls.length > 0);
  calls.length = 0;
  await refreshSubscription("legacy");
  assert.ok(calls.length > 0);
  await saveSubscriptions(loadSubscriptions().map(s => ({ ...s, url: url + "/changed" })));
  calls.length = 0;
  await assert.rejects(refreshSubscription("legacy"), { code: "http_consent_required" });
  assert.equal(calls.length, 0);
});

test("unsupported TLS pins do not replace working servers on refresh", async () => {
  globalThis.localStorage = makeStorage();
  const url = "https://panel.example/pinned";
  const profiles = [{ id: "original" }];
  await saveSubscriptions([{ id: "existing", url, profiles }]);
  const body = JSON.stringify({ outbounds: [{
    type: "trojan", server: "demo.example", server_port: 443, password: "example",
    tls: { enabled: true, certificate_public_key_sha256: [Buffer.alloc(32).toString("base64")] },
  }] });
  panel({ links: body });
  await assert.rejects(refreshSubscription("existing"), error => error.message === t("subs.unsupportedPin"));
  assert.deepEqual(loadSubscriptions()[0].profiles, profiles);
});

async function jsonSubscription(url) {
  globalThis.localStorage = makeStorage();
  panel();
  const sub = await addSubscriptionFromUrl(url);
  assert.equal(sub.xrayJson.use, true);
  assert.equal(sub.profiles[0].proto, "xray");
  return sub;
}

const stored = (id) => loadSubscriptions().find((s) => s.id === id);
const PROXY = "http://127.0.0.1:2080";

function tunnel(ctx, { endpoint = () => PROXY, transit = null, onWait } = {}) {
  diagnostics.length = 0;
  setSubscriptionProxy(endpoint);
  setSubscriptionTunnelTransit(transit);
  ctx.after(() => {
    setSubscriptionProxy(null);
    setSubscriptionTunnelTransit(null);
  });
  ctx.mock.method(globalThis, "setTimeout", (callback) => {
    onWait?.();
    queueMicrotask(callback);
  });
}

test("a short tunnel interruption retries the same subscription and format without going direct", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/retry");
  tunnel(ctx);
  const calls = [];
  invokeHandler = async (cmd, args) => {
    assert.equal(cmd, "fetch_subscription");
    calls.push(args);
    if (calls.length === 1) throw "[[subs.err.readInterrupted]]";
    return { status: 200, body: JSON_BODY, total: 345 };
  };
  const updated = await refreshSubscription(sub.id);
  assert.equal(updated.total, 345);
  assert.equal(updated.xrayJson.use, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].proxy, PROXY);
  assert.equal(calls[0].format, XRAY_JSON_FORMAT);
  assert.deepEqual(calls[1], calls[0]);
});

test("a second timeout stops the refresh, reports the cause and preserves the old servers", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/persist");
  const before = structuredClone(stored(sub.id));
  tunnel(ctx);
  const calls = panel({ json: { throw: "[[subs.err.fetchTimeout]]" } });
  await assert.rejects(refreshSubscription(sub.id), (error) =>
    error.transport && error.message.includes(t("subs.err.fetchTimeout").replace(/\.$/, "")));
  assert.deepEqual(calls.map(c => c.proxy), [PROXY, PROXY]);
  assert.deepEqual(stored(sub.id), before);
  assert.deepEqual(diagnostics, [
    { phase: "subscription_tunnel", result: "retry", reason: "fetch_timeout" },
    { phase: "subscription_tunnel", result: "failed", reason: "fetch_timeout" },
  ]);
});

test("a refresh started during a reconnect waits for the VPN and never falls through to direct", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/transition");
  let proxy = null;
  let connecting = true;
  let next = PROXY;
  tunnel(ctx, {
    endpoint: () => proxy,
    transit: () => connecting,
    onWait: () => { connecting = false; proxy = next; },
  });
  const calls = panel();
  await refreshSubscription(sub.id);
  assert.deepEqual(calls.map(c => c.proxy), [PROXY]);
  proxy = next = null;
  connecting = true;
  await assert.rejects(refreshSubscription(sub.id), { message: t("subs.proxyFallbackDisabled") });
  assert.equal(calls.length, 1);
});

test("waiting for a stuck VPN is bounded and sends no subscription data", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/wait");
  let waits = 0;
  tunnel(ctx, { endpoint: () => null, transit: () => true, onWait: () => { waits++; } });
  const calls = panel();
  await assert.rejects(refreshSubscription(sub.id), { code: "stale_subscription_route" });
  assert.ok(waits > 0 && waits <= 12);
  assert.equal(calls.length, 0);
  assert.deepEqual(diagnostics, [
    { phase: "subscription_tunnel", result: "failed", reason: "endpoint_unavailable" },
  ]);
});

test("a tunnel retry cannot use a lost endpoint or a stale session on the same port", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/retry-route");
  let proxy = PROXY;
  let current = true;
  let replacement = null;
  tunnel(ctx, {
    endpoint: () => proxy,
    onWait: () => { proxy = replacement; current = false; },
  });
  const calls = panel({ json: { throw: "[[subs.err.fetchTunnel]]" } });
  await assert.rejects(refreshSubscription(sub.id), { message: t("subs.proxyFallbackDisabled") });
  proxy = replacement = PROXY;
  current = true;
  await assert.rejects(refreshSubscription(sub.id, { allowRequest: () => current }), { code: "stale_subscription_route" });
  assert.deepEqual(calls.map(c => c.proxy), [PROXY, PROXY]);
});

test("manual refresh uses the live VPN port on retry and protects queued requests after disconnect", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/port-change");
  let proxy = PROXY;
  const replacement = "http://127.0.0.1:3080";
  tunnel(ctx, { endpoint: () => proxy, onWait: () => { proxy = replacement; } });
  const calls = [];
  invokeHandler = async (_cmd, args) => {
    calls.push(args.proxy);
    if (calls.length === 1) throw "[[subs.err.fetchTunnel]]";
    return { status: 200, body: JSON_BODY };
  };
  await refreshSubscription(sub.id);
  assert.deepEqual(calls, [PROXY, replacement]);

  const viaTunnel = subscriptionTunnelActive();
  proxy = null;
  await assert.rejects(refreshSubscription(sub.id, { viaTunnel }), { code: "stale_subscription_route" });
  const [result] = await refreshAllSubscriptions({ viaTunnel });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
});

test("both formats share one tunnel retry and a manual refresh cannot switch to direct between them", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/formats");
  const list = loadSubscriptions();
  list[0].xrayJson.checkedAt = 1;
  await saveSubscriptions(list);
  const before = structuredClone(stored(sub.id));
  let proxy = PROXY;
  tunnel(ctx, { endpoint: () => proxy });
  const calls = [];
  invokeHandler = async (_cmd, args) => {
    calls.push(args.format || "links");
    if (calls.length === 2) return { status: 200, body: LINKS };
    throw "[[subs.err.fetchInterrupted]]";
  };
  await assert.rejects(refreshSubscription(sub.id), error => error.transport);
  assert.deepEqual(calls, ["links", "links", XRAY_JSON_FORMAT]);
  assert.deepEqual(stored(sub.id), before);

  calls.length = 0;
  invokeHandler = async (_cmd, args) => {
    calls.push(args.proxy);
    proxy = null;
    return { status: 200, body: LINKS };
  };
  await assert.rejects(refreshSubscription(sub.id), { code: "stale_subscription_route" });
  assert.deepEqual(calls, [PROXY]);
  assert.deepEqual(stored(sub.id), before);
});

test("a queued fourth subscription cannot start directly after the tunnel disconnects", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/queue");
  await saveSubscriptions([1, 2, 3, 4].map(i => ({ ...sub, id: "s" + i, url: sub.url + i })));
  let proxy = PROXY;
  tunnel(ctx, { endpoint: () => proxy });
  const calls = [];
  invokeHandler = async (_cmd, args) => {
    calls.push(args.proxy);
    await Promise.resolve();
    proxy = null;
    return { status: 200, body: JSON_BODY };
  };
  const results = await refreshAllSubscriptions();
  assert.deepEqual(calls, [PROXY, PROXY, PROXY]);
  assert.deepEqual(results.map(r => r.ok), [true, true, true, false]);
  assert.equal(results[3].error, t("subs.proxyFallbackDisabled"));
});

test("tunnel retries exclude TLS errors, the overall deadline and panel responses", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/no-retry");
  tunnel(ctx);
  for (const json of [{ throw: "[[subs.err.fetchTls]]" }, { throw: "[[subs.err.tooSlow]]" }, { status: 429 }, { status: 502 }]) {
    const calls = panel({ json });
    await assert.rejects(refreshSubscription(sub.id));
    assert.deepEqual(calls.map(c => c.proxy), [PROXY]);
  }
  assert.deepEqual(diagnostics.map(event => event.reason), ["tls", "total_timeout"]);
});

test("an explicit direct retry remains opt-in and strict mode vetoes it", async (ctx) => {
  const sub = await jsonSubscription("https://panel.example/sub/direct");
  tunnel(ctx);
  const options = loadOptions();
  options.general.allowDirectSubscriptionFallback = true;
  saveOptions(options);
  const calls = panel({ json: { throw: "[[subs.err.fetchTimeout]]" } });
  await assert.rejects(refreshSubscription(sub.id));
  assert.deepEqual(calls.map(c => c.proxy), [PROXY, null]);
  options.privacy.strictTunnel = true;
  saveOptions(options);
  calls.length = 0;
  await assert.rejects(refreshSubscription(sub.id));
  assert.deepEqual(calls.map(c => c.proxy), [PROXY, PROXY]);
});

test("сбой связи при обновлении JSON-подписки не меняет серверы на ссылки", async () => {
  const sub = await jsonSubscription("https://panel.example/sub/timeout");
  const calls = panel({ json: { throw: "[[subs.err.readTimeout]]" } });
  await assert.rejects(refreshSubscription(sub.id), (error) => {
    assert.equal(error.transport, true);
    assert.equal(error.message, t("subs.err.readTimeout"));
    return true;
  });
  assert.deepEqual(calls.map((c) => c.format), [XRAY_JSON_FORMAT], "ссылки тем же медленным путём не запрашиваются");
  assert.equal(stored(sub.id).profiles[0].proto, "xray");
  assert.deepEqual(stored(sub.id).xrayJson, sub.xrayJson);
});

test("перегруженная панель (502) тоже не отменяет JSON", async () => {
  const sub = await jsonSubscription("https://panel.example/sub/502");
  const calls = panel({ json: { status: 502 } });
  await assert.rejects(refreshSubscription(sub.id), /HTTP 502/);
  assert.equal(calls.length, 1);
  assert.deepEqual(stored(sub.id).xrayJson, sub.xrayJson);
});

test("проба JSON без ответа не записывает «нет» на неделю", async () => {
  globalThis.localStorage = makeStorage();
  panel({ json: { throw: "[[subs.err.fetchTimeout]]" } });
  const sub = await addSubscriptionFromUrl("https://panel.example/sub/probe");
  assert.equal(sub.xrayJson, undefined, "решение не принято");
  assert.equal(sub.profiles[0].proto, "vless");

  const calls = panel();
  const refreshed = await refreshSubscription(sub.id);
  assert.deepEqual(calls.map((c) => c.format), ["links", XRAY_JSON_FORMAT], "следующее обновление пробует снова");
  assert.equal(refreshed.xrayJson.use, true);
  assert.equal(refreshed.profiles[0].proto, "xray");
});

test("отказ панели в JSON по-прежнему решает", async () => {
  globalThis.localStorage = makeStorage();
  panel({ json: { status: 404 } });
  const sub = await addSubscriptionFromUrl("https://panel.example/sub/404");
  assert.equal(sub.xrayJson.use, false);
});

test("недельная перепроверка без ответа оставляет подписку на JSON", async () => {
  const sub = await jsonSubscription("https://panel.example/sub/recheck");
  const list = loadSubscriptions();
  list[0].xrayJson.checkedAt = Date.now() - XRAY_JSON_RECHECK_MS - 1;
  saveSubscriptions(list);
  const before = stored(sub.id).xrayJson;

  panel({ json: { throw: "[[subs.err.fetchTunnel]]" } });
  await assert.rejects(refreshSubscription(sub.id), (error) => error.transport === true);
  assert.equal(stored(sub.id).profiles[0].proto, "xray");
  assert.deepEqual(stored(sub.id).xrayJson, before);
});

test("через туннель: в ошибке видна причина, прямого повтора нет", async () => {
  globalThis.localStorage = makeStorage();
  setSubscriptionProxy(() => "http://127.0.0.1:2080");
  try {
    let calls = panel({ links: { throw: "[[subs.err.fetchTimeout]]" } });
    await assert.rejects(addSubscriptionFromUrl("https://panel.example/sub/tunnel"), (error) => {
      assert.equal(error.transport, true);
      assert.ok(error.message.startsWith(t("subs.err.fetchTimeout").replace(/\.$/, "")), error.message);
      assert.equal(error.message, t("subs.tunnelFetchFailed", { reason: t("subs.err.fetchTimeout").replace(/\.$/, "") }));
      return true;
    });
    assert.ok(calls.every((c) => c.proxy === "http://127.0.0.1:2080"), "мимо туннеля запрос не ушёл");

    // Not a connection failure: the same on any path, so it isn't dressed up as a tunnel problem.
    calls = panel({ links: { throw: '[[subs.err.tooLarge {"mb":"16"}]]' } });
    await assert.rejects(addSubscriptionFromUrl("https://panel.example/sub/huge"), (error) => {
      assert.equal(error.transport, false);
      assert.equal(error.message, t("subs.err.tooLarge", { mb: "16" }));
      return true;
    });
    assert.equal(calls.length, 1);
  } finally {
    setSubscriptionProxy(null);
  }
});

test("background refresh stops between formats when the tunnel goes away or its port is reused", async () => {
  for (const replacement of [null, "http://127.0.0.1:2080"]) {
    const sub = await jsonSubscription("https://panel.example/sub/route");
    const list = loadSubscriptions();
    list[0].xrayJson.checkedAt = 1;
    await saveSubscriptions(list);
    const before = structuredClone(stored(sub.id));
    let proxy = "http://127.0.0.1:2080";
    let current = true;
    const calls = [];
    setSubscriptionProxy(() => proxy);
    try {
      invokeHandler = async (_cmd, args) => {
        calls.push(args.proxy);
        proxy = replacement;
        current = false;
        return { status: 200, body: LINKS };
      };
      await assert.rejects(refreshSubscription(sub.id, {
        allowRequest: endpoint => current && !!endpoint,
      }), { code: "stale_subscription_route" });
      assert.deepEqual(calls, ["http://127.0.0.1:2080"]);
      assert.deepEqual(stored(sub.id), before);
    } finally {
      setSubscriptionProxy(null);
    }
  }
});

test("a stale background job cannot start or commit, while manual refresh can still run offline from VPN", async () => {
  const sub = await jsonSubscription("https://panel.example/sub/session");
  const before = structuredClone(stored(sub.id));
  const calls = panel();
  await assert.rejects(refreshSubscription(sub.id, { allowRequest: Boolean }), { code: "stale_subscription_route" });
  assert.equal(calls.length, 0);
  let live = true;
  invokeHandler = async () => {
    live = false;
    return { status: 200, body: JSON_BODY, total: 567 };
  };
  await assert.rejects(refreshSubscription(sub.id, { allowRequest: () => live }), { code: "stale_subscription_route" });
  assert.deepEqual(stored(sub.id), before);
  assert.equal((await refreshSubscription(sub.id)).total, 567);
});

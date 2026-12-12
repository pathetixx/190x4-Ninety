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
globalThis.localStorage = makeStorage();
globalThis.window = {
  localStorage: globalThis.localStorage,
  __TAURI__: { core: { invoke: (...args) => invokeHandler(...args) } },
};

const { t } = await import("/lib/i18n/index.js");
const {
  XRAY_JSON_FORMAT,
  XRAY_JSON_RECHECK_MS,
  addSubscriptionFromUrl,
  loadSubscriptions,
  refreshSubscription,
  saveSubscriptions,
  setSubscriptionProxy,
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

async function jsonSubscription(url) {
  globalThis.localStorage = makeStorage();
  panel();
  const sub = await addSubscriptionFromUrl(url);
  assert.equal(sub.xrayJson.use, true);
  assert.equal(sub.profiles[0].proto, "xray");
  return sub;
}

const stored = (id) => loadSubscriptions().find((s) => s.id === id);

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

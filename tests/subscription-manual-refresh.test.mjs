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
let coreRunning;
globalThis.window = { __TAURI__: { core: { invoke: async (cmd, args) => {
  if (cmd === "fetch_subscription") return fetchPanel(args);
  if (cmd === "singbox_running") return coreRunning;
  return null;
} } } };

const { setLang, t } = await import("/lib/i18n/index.js");
const { loadOptions, saveOptions } = await import("/lib/options.js");
const { prepareManualRefresh } = await import("/lib/subscription-manual-refresh.js");
const {
  loadSubscriptions, refreshSubscription, refreshAllSubscriptions, saveSubscriptions,
  setSubscriptionProxy, XRAY_JSON_DECISION_VERSION,
} = await import("/lib/subscriptions.js");

// Exercise the real confirm modal, including dismissal by Esc and backdrop.
function modalDocument() {
  const dialogs = [];
  const doc = Object.assign(new EventTarget(), {
    documentElement: {},
    body: { appendChild: root => dialogs.push(root) },
    querySelectorAll: selector => selector === ".confirm-modal" ? dialogs.filter(d => !d.removed) : [],
    createElement() {
      const cancel = new EventTarget();
      const backdrop = new EventTarget();
      const ok = new EventTarget();
      cancel.focus = () => { doc.activeElement = cancel; };
      return {
        cancel, backdrop, ok,
        querySelectorAll: () => [backdrop, cancel],
        querySelector: selector => ({
          "[data-confirm-ok]": ok,
          "button[data-confirm-cancel]": cancel,
        })[selector],
        remove() { this.removed = true; },
      };
    },
  });
  globalThis.document = doc;
  return dialogs;
}

const PROXY = "http://127.0.0.1:2080";
const response = { status: 200, body: "vless://11111111-2222-3333-4444-555555555555@node.example:443?security=tls" };
const click = button => button.dispatchEvent(new Event("click"));

async function fixture(ctx, count = 1) {
  storage.clear();
  coreRunning = true;
  const dialogs = modalDocument();
  await setLang("ru");
  await saveSubscriptions(Array.from({ length: count }, (_, i) => ({
    id: String(i), url: "https://panel.example/" + i, profiles: [], lastUpdate: 1,
    xrayJson: { use: false, v: XRAY_JSON_DECISION_VERSION, checkedAt: Date.now() },
  })));
  const net = {
    desired: "connected", state: "idle", idleReady: true, session: null,
    epoch: 1, attempt: 1, strict: false, guarded: false,
  };
  const calls = [];
  setSubscriptionProxy(() => net.state === "connected" && net.session ? PROXY : null);
  ctx.after(() => setSubscriptionProxy(null));
  fetchPanel = async ({ proxy }) => { calls.push(proxy); return response; };
  const prepare = () => prepareManualRefresh(() => ({ ...net }), { all: count > 1 });
  async function run() {
    const options = await prepare();
    if (!options) return null;
    return count > 1 ? refreshAllSubscriptions(options) : refreshSubscription("0", options);
  }
  return { net, calls, dialogs, prepare, run };
}

test("unexpected stop warns before any request and all dismissal paths cancel the refresh", async ctx => {
  const { calls, dialogs, run } = await fixture(ctx);
  ctx.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  for (const dismiss of ["cancel", "backdrop", "Escape"]) {
    const job = run();
    const modal = dialogs.at(-1);
    await Promise.resolve();
    assert.equal(globalThis.document.activeElement, modal.cancel);
    assert.match(modal.innerHTML, /VPN неожиданно отключился/);
    assert.match(modal.innerHTML, /провайдер увидит ваш реальный IP-адрес/);
    assert.match(modal.innerHTML, /Обновить напрямую/);
    assert.match(modal.innerHTML, /Отмена/);
    assert.doesNotMatch(modal.innerHTML, /panel\.example/);
    if (dismiss === "Escape") globalThis.document.dispatchEvent(Object.assign(new Event("keydown"), { key: dismiss }));
    else click(modal[dismiss]);
    assert.equal(await job, null);
    assert.equal(modal.removed, true);
    assert.deepEqual(calls, []);
    assert.equal(loadSubscriptions()[0].lastUpdate, 1);
  }
});

test("consent applies only to this click and leaves direct fallback disabled", async ctx => {
  const { calls, dialogs, run } = await fixture(ctx);
  const first = run();
  assert.deepEqual(calls, []);
  click(dialogs[0].ok);
  await first;
  assert.deepEqual(calls, [null]);
  assert.equal(loadOptions().general.allowDirectSubscriptionFallback, false);
  const second = run();
  assert.equal(dialogs.length, 2);
  click(dialogs[1].cancel);
  await second;
  assert.deepEqual(calls, [null]);
});

test("refresh all asks once, including the fourth worker, even with direct fallback enabled", async ctx => {
  const { net, calls, dialogs, run } = await fixture(ctx, 4);
  net.state = "cleanup_error";
  const opts = loadOptions();
  opts.general.allowDirectSubscriptionFallback = true;
  saveOptions(opts);
  const cancelled = run();
  assert.match(dialogs[0].innerHTML, /всех подписок/);
  click(dialogs[0].cancel);
  assert.equal(await cancelled, null);
  assert.deepEqual(calls, []);
  const accepted = run();
  click(dialogs[1].ok);
  assert.ok((await accepted).every(r => r.ok));
  assert.deepEqual(calls, [null, null, null, null]);
  assert.equal(dialogs.length, 2);
});

test("intentional idle and a healthy VPN need no warning", async ctx => {
  const { net, calls, dialogs, run } = await fixture(ctx);
  net.desired = "idle";
  await run();
  Object.assign(net, { desired: "connected", state: "connected", session: {}, epoch: 2 });
  await run();
  assert.deepEqual(calls, [null, PROXY]);
  assert.equal(dialogs.length, 0);
});

test("recovery while the dialog is open uses the new tunnel", async ctx => {
  const { net, calls, dialogs, run } = await fixture(ctx);
  const job = run();
  Object.assign(net, { state: "connected", session: {}, epoch: 2 });
  click(dialogs[0].ok);
  await job;
  assert.deepEqual(calls, [PROXY]);
});

test("a later outage cannot reuse a queued confirmation, even under the same network intent", async ctx => {
  const { net, calls, dialogs, prepare } = await fixture(ctx);
  const job = prepare();
  click(dialogs[0].ok);
  const options = await job;
  net.attempt++;
  await assert.rejects(refreshSubscription("0", options), { code: "stale_subscription_route" });
  assert.deepEqual(calls, []);
});

test("an opted-in direct retry requires the core to still be running, even before the UI detects a crash", async ctx => {
  const { net, calls, run } = await fixture(ctx);
  Object.assign(net, { state: "connected", session: {} });
  const opts = loadOptions();
  opts.general.allowDirectSubscriptionFallback = true;
  saveOptions(opts);
  ctx.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  fetchPanel = async ({ proxy }) => {
    calls.push(proxy);
    if (proxy) throw "[[subs.err.fetchTunnel]]";
    return response;
  };
  coreRunning = false;
  await assert.rejects(run(), error => error.transport);
  assert.deepEqual(calls, [PROXY, PROXY]);
  coreRunning = true;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [PROXY, null]);
});

test("strict mode and a latched Kill Switch do not offer a direct override after an outage", async ctx => {
  const { net, calls, dialogs, run } = await fixture(ctx);
  for (const flag of ["strict", "guarded"]) {
    net[flag] = true;
    await assert.rejects(run(), { message: t("subs.proxyFallbackDisabled") });
    net[flag] = false;
  }
  assert.deepEqual(calls, []);
  assert.equal(dialogs.length, 0);
});

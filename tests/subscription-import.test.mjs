// Subscription import: broken nodes don't get into the config, the skipped counter is honest,
// and adding does NOT switch the active source.
import { test } from "node:test";
import assert from "node:assert/strict";

function makeStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
  };
}

globalThis.localStorage = makeStorage();

// A minimal DOM: the add modal touches the form fields, and the notification about
// skipped servers touches the toast stack. The import logic doesn't depend on the markup.
const fakeEl = () => {
  const el = {
    className: "", id: "", dataset: {}, innerHTML: "", hidden: false, children: [],
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {},
    appendChild(child) { el.children.push(child); return child; },
    insertBefore(child) { el.children.push(child); return child; },
    remove() {}, focus() {},
    querySelector() { return fakeEl(); }, querySelectorAll() { return []; },
    contains() { return false; },
  };
  return el;
};
globalThis.document = {
  body: fakeEl(),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => fakeEl(),
  addEventListener() {}, removeEventListener() {},
};

const PBK = "0i4XeZ4CjhIRfQvvyPP6mQR5X5Ov1DKV0KRWFhvQF1s";
const BODY = [
  `vless://00000000-0000-4000-8000-000000000001@ok1.example:443?security=reality&pbk=${PBK}&sni=a.example#ok1`,
  "vless://00000000-0000-4000-8000-000000000002@broken.example:443?security=reality&sni=a.example#broken",
  `vless://00000000-0000-4000-8000-000000000003@ok2.example:443?security=reality&pbk=${PBK}&sni=a.example#ok2`,
  "не ссылка вовсе",
].join("\n");

// The mock is set BEFORE importing the modules: subscriptions.js takes invoke on load.
globalThis.window = globalThis.window || {};
globalThis.window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      if (cmd === "profile_store_load") return { store: null, revision: 0 };
      if (cmd === "profile_store_replace") return { revision: args.expectedRevision + 1 };
      if (cmd === "fetch_subscription") {
        return { status: 200, body: BODY, profile_title: "panel" };
      }
      return null;
    },
  },
};

const { parseSubscriptionEntries, loadSubscriptions, setActiveSubscriptionId, saveSubscriptions } = await import("/lib/subscriptions.js");
const { importAddInput } = await import("/lib/add-modal.js");
const { getActiveSource, setActiveKind } = await import("/lib/singbox.js");
const { initializeProfileStore } = await import("/lib/profile-store.js");
await initializeProfileStore({ invoke: globalThis.window.__TAURI__.core.invoke, storage: localStorage });

test("парсер считает и отбрасывает всё, что ядро не примет", () => {
  const { profiles, skipped } = parseSubscriptionEntries(BODY);
  assert.equal(profiles.length, 2);
  assert.equal(skipped, 1);
  assert.deepEqual(profiles.map((p) => p.host), ["ok1.example", "ok2.example"]);
});

test("импорт подписки сохраняет её, но не делает активной", async () => {
  localStorage.clear();
  const res = await importAddInput("https://panel.example/sub");

  assert.equal(res.type, "sub");
  assert.equal(res.activate, false);
  assert.equal(localStorage.getItem("ninety.subscriptions.active"), null);

  assert.equal(localStorage.getItem("ninety.subscriptions.v1"), null);
  const subs = loadSubscriptions();
  assert.equal(subs.length, 1);
  assert.equal(subs[0].profiles.length, 2);
  assert.equal(subs[0].skipped, 1);
});

test("источник подписки отдаёт только пригодные ноды даже из старой записи", async () => {
  localStorage.clear();
  const { profiles } = parseSubscriptionEntries(BODY);
  const broken = { proto: "vless", name: "broken", host: "broken.example", port: 443, security: "reality", pbk: "" };
  await saveSubscriptions([
    { id: "sub-legacy", url: "https://panel.example/sub", name: "legacy", profiles: [...profiles, broken] },
  ]);
  setActiveSubscriptionId("sub-legacy");
  setActiveKind("sub");

  const source = getActiveSource();
  assert.equal(source.kind, "sub");
  assert.equal(source.nodes.length, 2);
  assert.ok(!source.nodes.some((n) => n.host === "broken.example"));
});

// The link list rejects entries by the same rules as a subscription, but
// used to report only the added ones: the user pasted 12 links, saw
// "Imported 8 configs" and didn't know that the core didn't accept four.
test("импорт списка ссылок сообщает о пропущенных", async () => {
  localStorage.clear();
  const res = await importAddInput(BODY);
  assert.equal(res.type, "list");
  assert.equal(res.skipped, 1);
  assert.match(res.message, /1/);
});

test("подписка по ссылке теряет заглушки, но HWID видит весь ответ", async () => {
  const { parseRemoteSubscription } = await import("/lib/subscriptions.js");
  const body = [
    "vless://uuid@127.0.0.1:80?security=none#remaining",
    "vless://uuid@ok1.example:443?security=none#ok1",
  ].join("\n");
  const { profiles, received } = parseRemoteSubscription(body);
  assert.deepEqual(profiles.map((p) => p.host), ["ok1.example"]);
  assert.equal(received.length, 2);

  const stub = parseRemoteSubscription("vless://uuid@0.0.0.0:1?security=none#Enable%20HWID");
  assert.equal(stub.profiles.length, 1);
});

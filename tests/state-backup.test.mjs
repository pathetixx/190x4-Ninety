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

const localStorage = makeStorage();
const sessionStorage = makeStorage();
let savedSnapshot = null;
let saveError = null;
let saveCalls = 0;
let stored;
let failReplace = false;

globalThis.localStorage = localStorage;
globalThis.sessionStorage = sessionStorage;
globalThis.window = {
  __TAURI__: {
    core: {
      invoke: async (cmd, args) => {
        if (cmd === "profile_store_load") return { store: null, exists: false, revision: 0 };
        if (cmd === "profile_store_clear") { stored = null; return; }
        if (cmd === "profile_store_replace") {
          if (failReplace) throw new Error("revision conflict");
          stored = args.store;
          return { revision: args.expectedRevision + 1 };
        }
        if (cmd === "state_backup_save") {
          if (saveError) throw saveError;
          saveCalls++;
          savedSnapshot = args.json;
          return;
        }
        if (cmd === "state_backup_load") return savedSnapshot;
        throw new Error(`unexpected invoke: ${cmd}`);
      },
    },
  },
};

const {
  backupForUpdate,
  backupNow,
  restoreIfEmpty,
  unwrapSnapshotEnvelope,
  validateSnapshot,
} = await import("/lib/state-backup.js");
const { clearProfileStore, initializeProfileStore, profileStoreIsDegraded } = await import("/lib/profile-store.js");

test("обычный backup остаётся best-effort, а OTA backup пробрасывает ошибку записи", async () => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("ninety.options.v1", "{}");
  saveError = new Error("disk full");
  try {
    await assert.doesNotReject(backupNow());
    await assert.rejects(backupForUpdate(), /disk full/);
  } finally {
    saveError = null;
  }
});

test("пустой localStorage не перетирает существующий дисковый снимок", async () => {
  localStorage.clear();
  sessionStorage.clear();
  savedSnapshot = "preserved-backup";
  const before = saveCalls;

  await backupNow();

  assert.equal(saveCalls, before);
  assert.equal(savedSnapshot, "preserved-backup");
});

test("OTA-снимок возвращает активный профиль и resume-маркер", async () => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("ninety.profiles.v1", JSON.stringify([{ id: "p-last", name: "Последний" }]));
  localStorage.setItem("ninety.profiles.active", "p-last");
  localStorage.setItem("ninety.active.kind", "single");

  await backupNow();
  assert.equal(JSON.parse(savedSnapshot)["ninety.update.resume"], undefined);

  localStorage.setItem("ninety.update.resume", JSON.stringify({ vpn: true, dpi: false }));
  await backupForUpdate();
  const otaSnapshot = JSON.parse(savedSnapshot);
  assert.equal(otaSnapshot["ninety.profiles.active"], "p-last");
  assert.equal(otaSnapshot["ninety.update.resume"], JSON.stringify({ vpn: true, dpi: false }));

  localStorage.clear();
  assert.equal(await restoreIfEmpty(), true);
  assert.equal(stored.active.profileId, "p-last");
  assert.equal(localStorage.getItem("ninety.profiles.active"), null);
  assert.equal(localStorage.getItem("ninety.update.resume"), JSON.stringify({ vpn: true, dpi: false }));
});

test("дисковый снимок сохраняет активный источник, выбранную ноду и включённый DPI", async () => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("ninety.options.v1", "{}");
  localStorage.setItem("ninety.profiles.v1", "[]");
  localStorage.setItem("ninety.subscriptions.v1", JSON.stringify([{ id: "sub-last", profiles: [{ stableId: "node-last" }] }]));
  localStorage.setItem("ninety.subscriptions.active", "sub-last");
  localStorage.setItem("ninety.active.kind", "sub");
  localStorage.setItem("ninety.proxy.selection.v1", JSON.stringify({ "sub:sub-last": "node-last" }));
  localStorage.setItem("ninety.dpi.enabled", "true");

  await backupNow();
  const snapshot = JSON.parse(savedSnapshot);
  assert.equal(snapshot["ninety.subscriptions.active"], "sub-last");
  assert.equal(snapshot["ninety.active.kind"], "sub");
  assert.equal(JSON.parse(snapshot["ninety.proxy.selection.v1"])["sub:sub-last"], "node-last");
  assert.equal(snapshot["ninety.dpi.enabled"], "true");
  await clearProfileStore();

  localStorage.clear();
  assert.equal(await restoreIfEmpty(), true);
  assert.equal(stored.active.subscriptionId, "sub-last");
  assert.equal(stored.proxySelection["sub:sub-last"], "node-last");
  assert.equal(localStorage.getItem("ninety.subscriptions.active"), null);
  assert.equal(localStorage.getItem("ninety.proxy.selection.v1"), null);
  assert.equal(localStorage.getItem("ninety.dpi.enabled"), "true");
});

test("profile-only recovery preserves strict settings and ignores stale session markers", async () => {
  localStorage.clear();
  sessionStorage.clear();
  await initializeProfileStore();
  await clearProfileStore();
  const live = JSON.stringify({ privacy: { strictTunnel: true }, general: { killSwitch: true } });
  localStorage.setItem("ninety.options.v1", live);
  savedSnapshot = JSON.stringify({
    "ninety.options.v1": "{}",
    "ninety.update.resume": JSON.stringify({ vpn: true }),
    "ninety.profiles.v1": JSON.stringify([{ id: "p1" }]),
    "ninety.subscriptions.v1": "[]",
  });
  assert.equal(await restoreIfEmpty(), true);
  assert.equal(stored.profiles[0].id, "p1");
  assert.equal(localStorage.getItem("ninety.options.v1"), live);
  assert.equal(localStorage.getItem("ninety.update.resume"), null);
});

test("a revision conflict keeps credentials out of WebView and preserves the backup for retry", async () => {
  localStorage.clear();
  sessionStorage.clear();
  await clearProfileStore();
  failReplace = true;
  const before = saveCalls;
  savedSnapshot = JSON.stringify({
    "ninety.options.v1": "{}",
    "ninety.profiles.v1": JSON.stringify([{ id: "p1" }]),
    "ninety.profiles.active": "p1",
    "ninety.subscriptions.v1": JSON.stringify([{ id: "s1" }]),
    "ninety.proxy.selection.v1": "{}",
    "ninety.update.resume": JSON.stringify({ vpn: true }),
  });
  assert.equal(await restoreIfEmpty(), true);
  assert.equal(profileStoreIsDegraded(), true);
  assert.equal(localStorage.length, 1);
  assert.equal(localStorage.getItem("ninety.options.v1"), "{}");
  await backupNow();
  assert.equal(saveCalls, before);
  assert.equal(sessionStorage.getItem("ninety.restore.attempted"), null);
  assert.equal(await restoreIfEmpty(), false);
  failReplace = false;
  await clearProfileStore();
  assert.equal(await restoreIfEmpty(), true);
  assert.equal(stored.subscriptions[0].id, "s1");
});

test("backup envelope принимает только object в поле keys", () => {
  const keys = {
    __schemaVersion: 2,
    "ninety.options.v1": "{}",
    "ninety.profiles.v1": "[]",
    "ninety.subscriptions.v1": "[]",
  };
  assert.equal(unwrapSnapshotEnvelope(keys), keys);
  assert.equal(unwrapSnapshotEnvelope({ keys }), keys);
  assert.equal(unwrapSnapshotEnvelope({ keys: [] }), null);
  assert.equal(unwrapSnapshotEnvelope({ keys: "invalid" }), null);
});

test("partial/corrupt backup отклоняется до записи", () => {
  assert.equal(validateSnapshot({
    __schemaVersion: 2,
    "ninety.options.v1": "{}",
    "ninety.profiles.v1": "not-json",
    "ninety.subscriptions.v1": "[]",
  }), false);
  assert.equal(validateSnapshot({
    __schemaVersion: 2,
    "ninety.options.v1": "{}",
    "ninety.profiles.v1": "[]",
    "ninety.subscriptions.v1": JSON.stringify([{ id: "s" }]),
    "ninety.active.kind": "sub",
    "ninety.subscriptions.active": "missing",
  }), false);
});

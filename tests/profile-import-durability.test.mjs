import { test } from "node:test";
import assert from "node:assert/strict";

const data = new Map();
globalThis.localStorage = {
  getItem: key => data.get(key) ?? null,
  setItem: (key, value) => data.set(key, value),
  removeItem: key => data.delete(key),
};
globalThis.window = {};
let disk = {
  profiles: [{ id: "original" }], subscriptions: [],
  active: { kind: "single", profileId: "original" }, revision: 1,
};
let next;
async function invoke(command, args) {
  if (command === "profile_store_load") return { store: disk, revision: disk.revision };
  assert.equal(command, "profile_store_replace");
  assert.equal(args.expectedRevision, disk.revision);
  if (next) {
    const gate = next;
    next = null;
    gate.entered.resolve();
    await gate.promise;
  }
  disk = { ...args.store, revision: disk.revision + 1 };
  return { revision: disk.revision };
}
const ps = await import("/lib/profile-store.js");
const { importAddInput } = await import("/lib/add-modal.js");
await ps.initializeProfileStore({ invoke, storage: localStorage });
const link = host => "vless://00000000-0000-4000-8000-000000000001@" + host + ".example:443?security=tls";

for (const failure of ["profile store exceeds limit", "write failed", null]) {
  test("импорт и параллельная запись подписки — " + (failure || "успех"), async () => {
    const gate = next = { ...Promise.withResolvers(), entered: Promise.withResolvers() };
    const pending = importAddInput([link("first"), link("second")].join("\n"));
    await gate.entered.promise;
    assert.deepEqual(ps.loadProfilesFromStore().map(p => p.id), ["original"]);
    const small = ps.saveSubscriptionsToStore([{ id: "new" }]);
    if (failure) {
      gate.reject(new Error(failure));
      await assert.rejects(pending, { code: failure.includes("limit") ? "too_large" : "write" });
    } else {
      gate.resolve();
      const result = await pending;
      assert.equal(result.source.id, ps.loadProfilesFromStore()[1].id);
    }
    assert.equal((await small).persisted, true);
    assert.deepEqual(disk.profiles, ps.loadProfilesFromStore());
    assert.equal(disk.profiles.length, failure ? 1 : 3);
    assert.equal(disk.active.profileId, "original");
    assert.equal(disk.subscriptions[0].id, "new");
  });
}

test("ошибка одиночного импорта не публикует профиль", async () => {
  const gate = next = { ...Promise.withResolvers(), entered: Promise.withResolvers() };
  const pending = importAddInput(link("third"));
  await gate.entered.promise;
  gate.reject(new Error("write failed"));
  await assert.rejects(pending, { code: "write" });
  assert.deepEqual(disk.profiles, ps.loadProfilesFromStore());
});

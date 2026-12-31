import { test } from "node:test";
import assert from "node:assert/strict";

function makeStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: (i) => Array.from(data.keys())[i] ?? null,
    getItem: (key) => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
  };
}

const localStorage = makeStorage();
let savedSnapshot = null;
let saveCalls = 0;

globalThis.localStorage = localStorage;
globalThis.sessionStorage = makeStorage();
globalThis.window = {
  __TAURI__: {
    core: {
      invoke: async (command, args) => {
        if (command !== "state_backup_save") throw new Error(`unexpected invoke: ${command}`);
        saveCalls++;
        savedSnapshot = args.json;
      },
    },
  },
};

const { backupForUpdate, backupSoon, backupNow, preservePendingUpdate } = await import("/lib/state-backup.js");
const { buildUpdateJournal, confirmUpdateResume, persistUpdateJournal, readUpdateResume } = await import("/lib/update-modal.js");

test("delayed background backup cannot overwrite the OTA resume snapshot", async () => {
  localStorage.setItem("ninety.options.v1", "{}");
  localStorage.setItem("ninety.profiles.v1", "[]");
  localStorage.setItem("ninety.subscriptions.v1", "[]");
  localStorage.setItem("ninety.update.resume", JSON.stringify({ vpn: true, dpi: false }));

  backupSoon(5);
  await backupForUpdate();
  const afterStrictSave = saveCalls;

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(saveCalls, afterStrictSave);
  assert.deepEqual(JSON.parse(savedSnapshot)["ninety.update.resume"], JSON.stringify({ vpn: true, dpi: false }));
});

test("VPN alone cannot retire a pending DPI and DoH resume or block future backups", async () => {
  const key = "ninety.update.resume";
  persistUpdateJournal(buildUpdateJournal({ vpn: true, dpi: true, doh: true }));
  await backupForUpdate();
  const resume = readUpdateResume();
  let dpi = false, doh = null, current = true;
  const finish = () => confirmUpdateResume(resume, {
    vpnReady: true, tun: false, isCurrent: () => current,
    invoke: async command => command === "dpi_running" ? dpi : doh,
  });
  assert.equal(await finish(), false);
  preservePendingUpdate();
  localStorage.setItem("ninety.theme", "dark");
  await backupNow();
  assert.ok(localStorage.getItem(key));
  assert.equal(JSON.parse(savedSnapshot)[key], localStorage.getItem(key));
  assert.equal(JSON.parse(savedSnapshot)["ninety.theme"], "dark");
  dpi = true;
  doh = { failed: true };
  assert.equal(await finish(), false);
  doh.failed = false;
  current = false;
  assert.equal(await finish(), false);
  current = true;
  assert.equal(await finish(), true);
  await backupNow();
  assert.equal(localStorage.getItem(key), null);
  assert.equal(JSON.parse(savedSnapshot)[key], undefined);
});

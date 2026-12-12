// The tray menu must not be rebuilt while the user holds it open:
// the replacement destroys the shown popup. In that case Rust answers applied:false,
// and the frontend must come back to this rebuild later.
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

const calls = [];
const events = new Map();
let outcome = { applied: true };

globalThis.localStorage = makeStorage();
globalThis.window = {
  __TAURI__: {
    core: {
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "set_tray_menu") return outcome;
        return null;
      },
    },
    event: { listen: async (name, handler) => { events.set(name, handler); return () => {}; } },
  },
};

const { initTray, syncTrayMenu } = await import("/lib/tray.js");

const ctx = {
  getState: () => "idle",
  getUpdateVersion: () => null,
  isUpdateBusy: () => false,
  onSetMode: () => {},
  onToggleVpn: () => {},
  onUpdateClick: () => {},
  onServerSelected: () => {},
};

const menuCalls = () => calls.filter(c => c.cmd === "set_tray_menu").length;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test("применённое меню запоминается: тот же payload второй раз не пересобирается", async () => {
  initTray(ctx);
  outcome = { applied: true };
  await syncTrayMenu();
  const after = menuCalls();
  assert.equal(after, 1);
  await syncTrayMenu();
  assert.equal(menuCalls(), after, "неизменившийся payload не гоняет меню заново");
});

test("отложенная пересборка не считается применённой и повторяется сама", async () => {
  const before = menuCalls();
  outcome = { applied: false };
  // force, otherwise dedup will decide the payload is the same and there's nothing to do.
  await syncTrayMenu({ force: true });
  assert.equal(menuCalls(), before + 1);

  // The menu closed — the retry goes through and the payload is finally remembered.
  outcome = { applied: true };
  await sleep(1700);
  assert.ok(menuCalls() >= before + 2, "отложенная пересборка должна повториться");

  const settled = menuCalls();
  await syncTrayMenu();
  assert.equal(menuCalls(), settled, "после успешного применения дедуп снова работает");
});

test("the strict tray offers individual servers even for a single grouped profile", async () => {
  const { getActiveSource, saveProfiles, setActiveProfileId, setActiveKind, strictPrivacyCandidates } =
    await import("/lib/singbox.js");
  const { parseXrayConfig } = await import("/lib/xray-config-import.js");
  const [profile] = parseXrayConfig({
    remarks: "DE",
    outbounds: [1, 2].map(n => ({
      tag: "de" + n, protocol: "trojan", settings: { address: "203.0.113." + n, port: 443, password: "example" },
    })),
    routing: { balancers: [{ tag: "location", selector: ["de"] }], rules: [{ balancerTag: "location" }] },
  }).profiles;
  saveProfiles([{ ...profile, id: "grouped" }]);
  setActiveProfileId("grouped");
  setActiveKind("single");
  const choices = strictPrivacyCandidates([getActiveSource().profile]);
  let strict = true;
  let switches = 0;
  initTray({
    ...ctx, getState: () => "connected", getEffectiveTag: () => choices[1].tag,
    isStrictPrivacy: () => strict, onServerSelected: () => { switches++; },
  });
  const menu = () => calls.filter(c => c.cmd === "set_tray_menu").at(-1).args.payload.servers;
  await syncTrayMenu();
  assert.deepEqual(menu().flat.map(row => row.id), choices.map(choice => choice.tag));
  assert.equal(menu().current.id, choices[1].tag);
  strict = false;
  await syncTrayMenu();
  assert.equal(menu().total, 0);
  await events.get("tray:select-server")({ payload: choices[0].tag });
  assert.equal(switches, 0, "a stale menu cannot change the active route");
});

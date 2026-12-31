import test from "node:test";
import assert from "node:assert/strict";
import { startupConnectRequested, startupRuntimePlan, useStartupProxy } from "../src/lib/startup-runtime-policy.js";

test("fallback updates the session and UI together and respects denied elevation", async () => {
  const changes = [];
  const deps = {
    setSessionMode: mode => changes.push(mode),
    applyModeToUI: async (mode, options) => changes.push([mode, options]),
  };
  assert.equal(await useStartupProxy({ strict: true, ...deps }), false);
  assert.deepEqual(changes, []);
  assert.equal(await useStartupProxy({ strict: false, ...deps }), true);
  assert.deepEqual(changes, ["systemProxy", ["systemProxy", { deferResume: true }]]);
  assert.deepEqual(startupRuntimePlan({
    autoconnect: true, mode: changes[0], dpiEnabled: true, dohEnabled: true, elevationDenied: true,
  }), { vpnWanted: true, tunWanted: false, dpiWanted: false, dohWanted: false, shouldRun: true });
});

test("DPI восстанавливается после обычного запуска приложения", () => {
  const plan = startupRuntimePlan({ autoconnect: false, resume: null, dpiEnabled: true, mode: "systemProxy" });
  assert.deepEqual(plan, { vpnWanted: false, tunWanted: false, dpiWanted: true, dohWanted: false, shouldRun: true });
});

test("DNS alone needs neither VPN nor bypass and pauses even in split TUN", () => {
  const input = { dohEnabled: true, dpiEnabled: false, mode: "proxy", tunSplitDiscord: true };
  assert.deepEqual(startupRuntimePlan(input), {
    vpnWanted: false, tunWanted: false, dpiWanted: false, dohWanted: true, shouldRun: true,
  });
  assert.equal(startupRuntimePlan({ ...input, mode: "tun" }).shouldRun, false);
  assert.equal(startupRuntimePlan({ ...input, mode: "tun", dpiEnabled: true }).dohWanted, false);
});

test("DPI остаётся на паузе в TUN без split Discord", () => {
  const plan = startupRuntimePlan({ autoconnect: false, resume: null, dpiEnabled: true, mode: "tun", tunSplitDiscord: false });
  assert.equal(plan.dpiWanted, false);
  assert.equal(plan.shouldRun, false);
});

test("a paused DPI-only OTA reaches journal cleanup without starting either engine", () => {
  const resume = { vpn: false, dpi: true };
  const input = { autoconnect: false, resume, dpiEnabled: true, mode: "tun", tunSplitDiscord: false };
  assert.deepEqual(startupRuntimePlan(input), {
    vpnWanted: false, tunWanted: true, dpiWanted: false, dohWanted: false, shouldRun: true,
  });
  assert.equal(startupRuntimePlan({ ...input, tunSplitDiscord: true }).dpiWanted, true);
  assert.equal(startupRuntimePlan({ ...input, resume: null }).shouldRun, false);
});

test("автозапуск по-прежнему поднимает VPN", () => {
  const plan = startupRuntimePlan({ autoconnect: true, resume: null, dpiEnabled: false, mode: "proxy" });
  assert.equal(plan.vpnWanted, true);
  assert.equal(plan.shouldRun, true);
});

test("настройка «При запуске»: off не подключает", () => {
  assert.equal(startupConnectRequested({ setting: "off", lastState: "on" }), false);
  assert.equal(startupConnectRequested({ setting: undefined, lastState: "on" }), false);
});

test("настройка «При запуске»: always подключает всегда", () => {
  assert.equal(startupConnectRequested({ setting: "always", lastState: "off" }), true);
  assert.equal(startupConnectRequested({ setting: "always", lastState: null }), true);
});

test("настройка «При запуске»: restore уважает ручное отключение", () => {
  assert.equal(startupConnectRequested({ setting: "restore", lastState: "on" }), true);
  assert.equal(startupConnectRequested({ setting: "restore", lastState: "off" }), false);
  assert.equal(startupConnectRequested({ setting: "restore", lastState: null }), false);
});

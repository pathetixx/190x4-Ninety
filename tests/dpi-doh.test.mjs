import test from "node:test";
import assert from "node:assert/strict";

const storage = new Map([
  ["ninety.options.v1", JSON.stringify({ privacy: { strictTunnel: false }, route: { tunSplitDiscord: true } })],
]);
globalThis.localStorage = {
  getItem: k => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: k => storage.delete(k),
};
const body = { innerHTML: "", querySelectorAll: () => [] };
const handlers = {};
globalThis.document = {
  getElementById: id => id === "dpi-body" ? body : null,
  querySelector: () => null,
  addEventListener: (name, fn) => { handlers[name] = fn; },
};
const calls = [];
const events = {};
let generation = 0;
globalThis.window = {
  __TAURI__: {
    core: { invoke: async (cmd, params) => {
      if (cmd === "dpi_strategies") return JSON.stringify([{ id: "alt11", name: "ALT11", args: [] }]);
      if (cmd === "dpi_running") return false;
      if (cmd === "dpi_versions") return { app: "1.0", engine: "winws2", strategies: "1" };
      if (cmd === "dpi_hosts_status") return { applied: false, entries: 0 };
      if (cmd === "dpi_fake_payloads") return { options: [] };
      if (cmd === "dpi_start") { calls.push(params.dohIp); return ++generation; }
      if (cmd === "dpi_stop") calls.push("stop");
      return null;
    } },
    event: { listen: async (name, fn) => { events[name] = fn; } },
  },
  dispatchEvent: () => {},
};

const { mountDpiView, toggleDpi, setDpiVpnMode, prepareDpiVpnMode, dpiDohIp } = await import("/lib/dpi-view.js");
await mountDpiView({ ensureElevated: async () => true });
async function fire(type, selector, value) {
  const match = s => s === selector;
  handlers[type]({ target: { closest: match, matches: match, value }, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
}

test("DoH accepts IP literals only", () => {
  for (const value of ["", "8.8.8.8/32", "1.1.1.1:53", "https://example.com", "user@example.com", "999.1.1.1"]) {
    assert.equal(dpiDohIp(value), "");
  }
  assert.equal(dpiDohIp(" 1.1.1.1 "), "1.1.1.1");
  assert.equal(dpiDohIp("2001:4860:4860::8888"), "2001:4860:4860::8888");
});

test("DoH is opt-in, follows DPI and stays out of split TUN", async () => {
  assert.match(body.innerHTML, /data-dpi-doh\s+aria-labelledby="dpi-doh-label"\s+data-on="false"/);
  assert.doesNotMatch(body.innerHTML, /data-dpi-doh-server/);
  await toggleDpi();
  assert.deepEqual(calls, [null]);
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls, [null, "stop", "1.1.1.1"]);
  assert.equal(storage.get("ninety.dpi.dohEnabled"), "true");
  await fire("change", "[data-dpi-doh-server]", "8.8.8.8");
  assert.equal(calls.at(-1), "8.8.8.8");
  events["dpi:doh"]({ payload: [generation - 1, true] });
  assert.doesNotMatch(body.innerHTML, /DoH is unavailable/);
  events["dpi:doh"]({ payload: [generation, true] });
  assert.match(body.innerHTML, /DoH is unavailable/);
  events["dpi:doh"]({ payload: [generation, false] });
  assert.doesNotMatch(body.innerHTML, /DoH is unavailable/);

  await prepareDpiVpnMode("tun");
  assert.equal(calls.at(-1), "stop");
  await setDpiVpnMode("tun");
  assert.equal(calls.at(-1), null);
  await setDpiVpnMode("proxy");
  assert.deepEqual(calls.slice(-2), ["stop", "8.8.8.8"]);
  await toggleDpi();
  const stopped = calls.length;
  await fire("change", "[data-dpi-doh-server]", "custom");
  await fire("input", "[data-dpi-doh-ip]", "2.2.2.2");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(storage.get("ninety.dpi.dohIp"), "2.2.2.2");
  assert.equal(calls.length, stopped);
  await toggleDpi();
  assert.equal(calls.at(-1), "2.2.2.2");
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls.slice(-2), ["stop", null]);
  assert.equal(storage.get("ninety.dpi.dohEnabled"), "false");
});

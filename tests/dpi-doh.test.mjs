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
let probeResults = null;
let startError = null;
const checks = [];
globalThis.window = {
  __TAURI__: {
    core: { invoke: async (cmd, params) => {
      if (cmd === "dpi_strategies") return JSON.stringify([{ id: "alt11", name: "ALT11", args: [] }]);
      if (cmd === "dpi_running") return false;
      if (cmd === "dpi_versions") return { app: "1.0", engine: "winws2", strategies: "1" };
      if (cmd === "dpi_hosts_status") return { applied: false, entries: 0 };
      if (cmd === "dpi_fake_payloads") return { options: [] };
      if (cmd === "dpi_doh_check") {
        checks.push(params.servers);
        return probeResults ?? params.servers.map(() => ({ Ok: 35 }));
      }
      if (cmd === "dpi_start") {
        calls.push(params.dohServers);
        if (startError) throw startError;
        return ++generation;
      }
      if (cmd === "dpi_stop") calls.push("stop");
      return null;
    } },
    event: { listen: async (name, fn) => { events[name] = fn; } },
  },
  dispatchEvent: () => {},
};

const { mountDpiView, toggleDpi, setDpiVpnMode, prepareDpiVpnMode, dpiDohIp, dpiDohServers } = await import("/lib/dpi-view.js");
await mountDpiView({ ensureElevated: async () => true });
async function fire(type, selector, value) {
  const match = s => s === selector;
  handlers[type]({ target: { closest: match, matches: match, value }, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
}

test("DoH IP parser accepts IP literals only", () => {
  for (const value of ["", "8.8.8.8/32", "1.1.1.1:53", "https://example.com", "user@example.com", "999.1.1.1"]) {
    assert.equal(dpiDohIp(value), "");
  }
  assert.equal(dpiDohIp(" 1.1.1.1 "), "1.1.1.1");
  assert.equal(dpiDohIp("2001:4860:4860::8888"), "2001:4860:4860::8888");
});

test("DoH lists normalize addresses, keep priority and reject malformed entries", () => {
  assert.deepEqual(dpiDohServers("dns.example.org, https://dns.example.org/dns-query, 1.1.1.1, 2001:4860:4860::8888, https://dns.example.org:8443/path"),
    ["https://dns.example.org/dns-query", "https://1.1.1.1/dns-query", "https://[2001:4860:4860::8888]/dns-query", "https://dns.example.org:8443/path"]);
  for (const raw of ["", "http://dns.example.org", "user@example.com", "https://user@dns.example.org/", "1.1.1.1,", "a.b,,c.d",
    "https://1.2/", "1.2", "999.1.1.1", "https://a.b/#test", "https://a.b/?q=x", "a.b:443", "https://a.b:0/", "a.b,c.d,e.f,g.h,i.j,k.l,m.n"]) {
    assert.equal(dpiDohServers(raw), null, raw);
  }
});

test("DoH is opt-in, follows DPI and stays out of split TUN", async () => {
  assert.match(body.innerHTML, /data-dpi-doh\s+aria-labelledby="dpi-doh-label"\s+data-on="false"/);
  assert.doesNotMatch(body.innerHTML, /data-dpi-doh-server/);
  await toggleDpi();
  assert.deepEqual(calls, [null]);
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls, [null, "stop", ["https://1.1.1.1/dns-query"]]);
  assert.equal(storage.get("ninety.dpi.dohEnabled"), "true");
  await fire("change", "[data-dpi-doh-server]", "8.8.8.8");
  assert.deepEqual(calls.at(-1), ["https://8.8.8.8/dns-query"]);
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
  const count = checks.length;
  await fire("change", "[data-dpi-doh-server]", "9.9.9.9");
  assert.equal(checks.length, count);
  await setDpiVpnMode("proxy");
  assert.deepEqual(calls.slice(-2), ["stop", ["https://9.9.9.9/dns-query"]]);
  await toggleDpi();
  const stopped = calls.length;
  await fire("change", "[data-dpi-doh-server]", "custom");
  await fire("input", "[data-dpi-doh-ip]", "2.2.2.2");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(storage.get("ninety.dpi.dohIp"), "2.2.2.2");
  assert.equal(calls.length, stopped);
  await toggleDpi();
  assert.deepEqual(calls.at(-1), ["https://2.2.2.2/dns-query"]);
  await fire("input", "[data-dpi-doh-ip]", "dns.example.org, 1.1.1.1");
  probeResults = [{ Err: "dpi.doh.tls" }, { Ok: 27 }];
  await fire("submit", "[data-dpi-doh-form]");
  assert.deepEqual(calls.at(-1), ["https://dns.example.org/dns-query", "https://1.1.1.1/dns-query"]);
  events["dpi:doh"]({ payload: [generation, false, 1, probeResults] });
  assert.match(body.innerHTML, /Active · 27 ms/);
  assert.match(body.innerHTML, /TLS failed/);
  const before = calls.length;
  probeResults = [{ Err: "dpi.doh.dns" }];
  await fire("input", "[data-dpi-doh-ip]", "other.example.org");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(calls.length, before);
  assert.equal(storage.get("ninety.dpi.dohIp"), "dns.example.org, 1.1.1.1");
  assert.match(body.innerHTML, /DNS lookup failed/);
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls.slice(-2), ["stop", null]);
  assert.equal(storage.get("ninety.dpi.dohEnabled"), "false");
  await toggleDpi();
  await fire("click", "[data-dpi-doh]");
  startError = "[[dpi.doh.tls]]";
  await toggleDpi();
  assert.match(body.innerHTML, /TLS failed/);
  assert.doesNotMatch(body.innerHTML, /ERROR · DRIVER|engine didn't start/);
  startError = "[[dpi.doh.driver]]";
  await toggleDpi();
  assert.match(body.innerHTML, /ERROR · DRIVER/);
  assert.match(body.innerHTML, /DNS capture with WinDivert/);
});

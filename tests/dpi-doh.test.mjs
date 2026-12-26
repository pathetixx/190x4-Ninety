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
let stopError = null;
let session = null;
globalThis.window = {
  __TAURI__: {
    core: { invoke: async (cmd, params) => {
      if (cmd === "dpi_strategies") return JSON.stringify([{ id: "alt11", name: "ALT11", args: [] }]);
      if (cmd === "dpi_running") return false;
      if (cmd === "dpi_versions") return { app: "1.0", engine: "winws2", strategies: "1" };
      if (cmd === "dpi_hosts_status") return { applied: false, entries: 0 };
      if (cmd === "dpi_fake_payloads") return { options: [] };
      if (cmd === "dpi_doh_status") return session;
      if (cmd === "dpi_doh_start") {
        calls.push(params.servers);
        if (startError) throw startError;
        const probes = probeResults ?? params.servers.map(() => ({ Ok: 35 }));
        const active = probes.findIndex(p => p.Ok != null);
        if (active < 0) return { Rejected: probes };
        session = { generation: ++generation, failed: false, active, probes, answered: 0 };
        return { Running: session };
      }
      if (cmd === "dpi_doh_stop") {
        calls.push("dns-stop");
        if (stopError) throw stopError;
        session = null;
      }
      if (cmd === "dpi_start") {
        assert.equal("dohServers" in params, false);
        calls.push("start");
        return 42;
      }
      if (cmd === "dpi_stop") calls.push("stop");
      return null;
    } },
    event: { listen: async (name, fn) => { events[name] = fn; } },
  },
  dispatchEvent: () => {},
};

const { mountDpiView, autostartDohIfEnabled, toggleDpi, setDpiVpnMode, prepareDpiVpnMode, dpiDohIp, dpiDohServers } = await import("/lib/dpi-view.js");
let elevated = true;
await mountDpiView({ ensureElevated: async () => elevated });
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

test("standalone DNS survives DPI restarts and ignores stale count updates", async () => {
  assert.match(body.innerHTML, /data-dpi-doh\s+aria-labelledby="dpi-doh-label"\s+data-on="false"/);
  assert.match(body.innerHTML, /data-dpi-doh-server/);
  await fire("change", "[data-dpi-doh-server]", "custom");
  await fire("input", "[data-dpi-doh-ip]", "dns.wlrus.cfd");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(storage.get("ninety.dpi.dohIp"), "dns.wlrus.cfd");
  assert.deepEqual(calls, []);
  elevated = false;
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls, []);
  elevated = true;
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls, [["https://dns.wlrus.cfd/dns-query"]]);
  assert.equal(storage.get("ninety.dpi.dohStandalone"), "true");
  assert.notEqual(storage.get("ninety.dpi.enabled"), "true");
  assert.match(body.innerHTML, /Queries answered · 0/);
  events["dpi:doh"]({ payload: { ...session, answered: 17 } });
  events["dpi:doh"]({ payload: { ...session, answered: 12 } });
  events["dpi:doh"]({ payload: { ...session, generation: generation - 1, failed: true } });
  assert.doesNotMatch(body.innerHTML, /DoH is unavailable/);
  await toggleDpi();
  await toggleDpi();
  assert.deepEqual(calls.slice(1), ["start", "stop"]);
  assert.match(body.innerHTML, /Queries answered · 17/);
  await fire("change", "[data-dpi-doh-server]", "8.8.8.8");
  assert.deepEqual(calls.at(-1), ["https://8.8.8.8/dns-query"]);
  assert.match(body.innerHTML, /Queries answered · 0/);
  events["dpi:doh"]({ payload: { ...session, failed: true } });
  assert.match(body.innerHTML, /DoH is unavailable/);
  events["dpi:doh"]({ payload: session });
  assert.doesNotMatch(body.innerHTML, /DoH is unavailable/);

  await toggleDpi();
  stopError = "stop failed";
  assert.equal(await prepareDpiVpnMode("tun"), false);
  stopError = null;
  assert.equal(await prepareDpiVpnMode("tun"), true);
  assert.equal(calls.at(-1), "dns-stop");
  const count = calls.length;
  await setDpiVpnMode("tun");
  assert.match(body.innerHTML, /data-state="paused"/);
  await fire("change", "[data-dpi-doh-server]", "9.9.9.9");
  assert.equal(calls.length, count);
  await setDpiVpnMode("proxy");
  assert.deepEqual(calls.slice(count), [["https://9.9.9.9/dns-query"]]);
  await toggleDpi();
  await fire("change", "[data-dpi-doh-server]", "custom");
  await fire("input", "[data-dpi-doh-ip]", "dns.wlrus.cfd");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(storage.get("ninety.dpi.dohIp"), "dns.wlrus.cfd");
  assert.deepEqual(calls.at(-1), ["https://dns.wlrus.cfd/dns-query"]);
  await fire("input", "[data-dpi-doh-ip]", "dns.example.org, 1.1.1.1");
  probeResults = [{ Err: "dpi.doh.tls" }, { Ok: 27 }];
  await fire("submit", "[data-dpi-doh-form]");
  assert.deepEqual(calls.at(-1), ["https://dns.example.org/dns-query", "https://1.1.1.1/dns-query"]);
  assert.match(body.innerHTML, /Active · 27 ms/);
  assert.match(body.innerHTML, /TLS failed/);
  const previous = session;
  probeResults = [{ Err: "dpi.doh.dns" }];
  await fire("input", "[data-dpi-doh-ip]", "other.example.org");
  await fire("submit", "[data-dpi-doh-form]");
  assert.equal(session, previous);
  assert.equal(storage.get("ninety.dpi.dohIp"), "dns.example.org, 1.1.1.1");
  assert.match(body.innerHTML, /DNS lookup failed/);
  assert.match(body.innerHTML, /Active · 27 ms/);
  probeResults = null;
  session = null;
  assert.equal(await autostartDohIfEnabled(), true);
  assert.deepEqual(calls.at(-1), ["https://dns.example.org/dns-query", "https://1.1.1.1/dns-query"]);
  const restored = session;
  await autostartDohIfEnabled();
  assert.equal(session, restored);
  await toggleDpi();
  await fire("click", "[data-dpi-doh]");
  assert.deepEqual(calls.slice(-2), ["start", "dns-stop"]);
  assert.equal(storage.get("ninety.dpi.dohStandalone"), "false");
  assert.equal(storage.get("ninety.dpi.enabled"), "true");
  events["dpi:doh"]({ payload: restored });
  assert.doesNotMatch(body.innerHTML, /Queries answered/);
  startError = "[[dpi.doh.driver]]";
  await fire("click", "[data-dpi-doh]");
  assert.match(body.innerHTML, /DNS capture with WinDivert/);
  assert.match(body.innerHTML, /Bypass active/);
  assert.equal(storage.get("ninety.dpi.dohStandalone"), "false");
  await toggleDpi();
});

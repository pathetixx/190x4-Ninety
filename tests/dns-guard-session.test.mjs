import { test } from "node:test";
import assert from "node:assert/strict";

const data = new Map();
globalThis.localStorage = {
  getItem: key => data.get(key) ?? null,
  setItem: (key, value) => data.set(key, value),
};
let probe;
globalThis.window = { __TAURI__: { core: { invoke: () => probe() } } };
const { startDnsGuard, stopDnsGuard } = await import("/lib/dns-guard.js");
const { loadOptions } = await import("/lib/options.js");

for (const status of ["dead", "ok"]) {
  test("late DNS result cannot modify a later session: " + status, async (t) => {
    let tick, probes = 0, reconnects = 0, alerts = 0;
    t.mock.method(globalThis, "setInterval", fn => { tick = fn; return 3; });
    t.mock.method(globalThis, "clearInterval", () => {});
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    probe = async () => {
      if (++probes < 3) return { status: "dead" };
      entered.resolve();
      return gate.promise;
    };
    const start = () => startDnsGuard({
      isConnected: () => true, onDnsSwitched: () => { reconnects++; }, toast: () => { alerts++; },
    });
    const old = loadOptions().dns.directAddress;
    start();
    const previous = tick();
    await entered.promise;
    stopDnsGuard();
    start();
    gate.resolve({ status });
    await previous;
    assert.equal(probes, 3);
    assert.equal(loadOptions().dns.directAddress, old);
    assert.equal(alerts + reconnects, 0);
    probe = async () => { probes++; return { status: "ok" }; };
    await tick();
    assert.equal(probes, 4);
    stopDnsGuard();
  });
}

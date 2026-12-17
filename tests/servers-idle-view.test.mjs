import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";

// Exercise the actual context menu and toolbar handlers with a synthetic store.
class FakeElement {
  handlers = {};
  style = {};
  dataset = {};
  innerHTML = "";
  addEventListener(name, callback) { (this.handlers[name] ??= []).push(callback); }
  removeEventListener() {}
  setAttribute() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  remove() {}
  getBoundingClientRect() { return { width: 140, height: 100 }; }
  async fire(name, event = {}) {
    for (const fn of this.handlers[name] ?? []) await fn(event);
  }
  click() { return this.fire("click"); }
}

test("issue 6: disconnected source switch, measure one, measure all and select for next connect", async t => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const screen = new FakeElement(), grid = new FakeElement(), all = new FakeElement();
  const elements = {
    "proxies-grid": grid, "proxies-meta": new FakeElement(), "proxies-test": all,
    "proxies-rec": new FakeElement(),
  };
  let menu = null;
  globalThis.Element = FakeElement;
  globalThis.document = Object.assign(new FakeElement(), {
    body: { appendChild(el) { menu = el; } },
    createElement: () => new FakeElement(),
    getElementById: key => elements[key] ?? null,
    querySelector: () => screen,
  });
  const calls = [], toasts = [];
  let strict = false, release;
  let answer = 42;
  async function invoke(cmd, args) {
    calls.push(cmd);
    if (cmd === "cancel_idle_measurement") return;
    if (cmd !== "measure_idle_servers") throw new Error("Unexpected command");
    const { outbounds } = args.spec;
    if (answer === "reject-b" && outbounds.some(o => o.server === "b.invalid")) throw "probe_rejected";
    if (answer === null) await new Promise(resolve => { release = resolve; });
    return { [outbounds[0].tag]: answer === "reject-b" ? 51 : answer };
  }
  globalThis.window = Object.assign(new EventTarget(), { innerHeight: 640, innerWidth: 950 });
  const store = await import("/lib/profile-store.js");
  await store.initializeProfileStore({ storage: globalThis.localStorage });
  const profiles = ["a","b"].map(id => ({ id, name: id, proto: "socks", host: id + ".invalid", port: 1080 }));
  store.saveProfilesToStore(profiles);
  store.saveSubscriptionsToStore([{ id: "c", profiles }]);
  store.setActiveProfileIdInStore("a");
  globalThis.window.__TAURI__ = { core: { invoke } };
  const view = await import("/lib/proxies-view.js");
  const { getActiveSource } = await import("/lib/singbox.js");
  const { getRememberedProxySelection } = await import("/lib/proxy-selection.js");
  let liveEvents = 0;
  globalThis.window.addEventListener("ninety:node-changed", () => { liveEvents++; });
  view.mountProxiesView({
    onToast: (text, kind) => toasts.push([kind, text]),
    getConnection: () => ({ state: "idle", desired: "idle", idleReady: true, session: null, strict }),
    isStrictPrivacy: () => strict, invoke,
  });
  t.after(view.onProxiesViewLeave);
  store.setActiveProfileIdInStore("b");
  view.resetProxiesViewForSourceChange();
  view.onProxiesViewEnter();
  async function open(tag) {
    const row = Object.assign(new FakeElement(), { dataset: { tag } });
    await screen.fire("contextmenu", {
      target: { closest: () => row }, preventDefault() {}, clientX: 50, clientY: 50,
    });
  }
  async function choose(act) {
    await menu.fire("click", { target: { closest: () => ({ dataset: { act } }) } });
    await tick();
  }
  await open("proxy");
  assert.match(menu.innerHTML, /data-act="test"/);
  await choose("test");
  assert.deepEqual(calls, ["measure_idle_servers"]);
  assert.match(grid.innerHTML, />42<span/);
  assert.doesNotMatch(grid.innerHTML, /data-stale="true"|data-live="true"/);
  assert.equal(toasts.length, 0);

  store.setActiveSubscriptionIdInStore("c");
  store.setActiveKindInStore("sub");
  view.resetProxiesViewForSourceChange();
  assert.doesNotMatch(grid.innerHTML, />42<span/);
  await all.click();
  assert.deepEqual(toasts.at(-1), ["warn", "1 of 2 responding"]);
  const tag = view.nodesFromSource()[0].clashTag;
  await open(tag);
  await choose("pin");
  assert.equal(getRememberedProxySelection(getActiveSource()), tag);
  assert.equal(liveEvents, 0);
  assert.doesNotMatch(grid.innerHTML, /data-live="true"/);
  answer = 0;
  await all.click();
  assert.deepEqual(toasts.at(-1), ["error", "0 of 2 responding"]);
  assert.doesNotMatch(grid.innerHTML, />42<span/);

  answer = null;
  const old = all.click();
  assert.equal(all.disabled, true);
  view.resetProxiesViewForSourceChange();
  assert.equal(calls.at(-1), "cancel_idle_measurement");
  answer = 95;
  release();
  await old;
  assert.equal(all.disabled, false);
  assert.doesNotMatch(grid.innerHTML, />95<span/);
  assert.equal(toasts.length, 2);
  assert.deepEqual(calls, [...Array(4).fill("measure_idle_servers"), "cancel_idle_measurement"]);

  answer = "reject-b";
  await all.click();
  assert.deepEqual(toasts.at(-1), ["warn", "1 of 2 responded. Couldn't test 1."]);
  assert.match(grid.innerHTML, />51<span/);
  const commandCount = calls.length;

  strict = true;
  view.resetProxiesViewForSourceChange();
  await open(tag);
  assert.doesNotMatch(menu.innerHTML, /data-act="test"/);
  assert.equal(all.hidden, true);
  await all.click();
  assert.equal(calls.length, commandCount);
});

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
  closest() { return null; }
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
    "proxies-rec": new FakeElement(), "proxies-q": new FakeElement(),
  };
  let menu = null;
  globalThis.Element = FakeElement;
  globalThis.document = Object.assign(new FakeElement(), {
    body: { appendChild(el) { menu = el; } },
    createElement: () => new FakeElement(),
    getElementById: key => elements[key] ?? null,
    querySelector: () => screen,
  });
  const calls = [], toasts = [], progress = [];
  const meta = elements["proxies-meta"];
  let strict = false, release;
  let answer = 42;
  let liveSession = null, liveSnapshot;
  async function invoke(cmd, args) {
    calls.push(cmd);
    if (cmd === "cancel_idle_measurement") return;
    if (cmd === "clash_get_proxies") return liveSnapshot;
    if (cmd === "clash_test_node") return answer(args.name, args.url);
    if (cmd !== "measure_idle_servers") throw new Error("Unexpected command");
    progress.push(meta.textContent);
    const { outbounds } = args.spec;
    if (typeof answer === "function") {
      return Object.fromEntries(outbounds.map(o => [o.tag, answer(o.tag, args.spec.url)]));
    }
    if (answer === "reject-b" && outbounds.some(o => o.server === "b.invalid")) throw "probe_rejected";
    if (answer === null) await new Promise(resolve => { release = resolve; });
    return Object.fromEntries(outbounds.map(o => [
      o.tag, answer === "reject-b" ? 51 : o.server === "b.invalid" && o.tag !== "proxy" ? 0 : answer,
    ]));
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
  const { getProbeHistory } = await import("/lib/delay-history.js");
  const { getRememberedProxySelection } = await import("/lib/proxy-selection.js");
  let liveEvents = 0;
  globalThis.window.addEventListener("ninety:node-changed", () => { liveEvents++; });
  view.mountProxiesView({
    onToast: (text, kind) => toasts.push([kind, text]),
    getConnection: () => liveSession ? { state: "connected", session: liveSession, strict }
      : { state: "idle", desired: "idle", idleReady: true, session: null, strict },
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
  assert.equal(progress.at(-1), "rechecking 0 of 1 · 1 of 2 responding");
  assert.equal(meta.textContent, "1 of 2 responding · no reply from 1");
  assert.match(grid.innerHTML, /data-no-reply/);
  const second = view.nodesFromSource()[1].clashTag;
  assert.deepEqual(getProbeHistory(getActiveSource(), second), [0]);
  const tag = view.nodesFromSource()[0].clashTag;
  await open(tag);
  await choose("pin");
  assert.equal(getRememberedProxySelection(getActiveSource()), tag);
  assert.equal(liveEvents, 0);
  assert.doesNotMatch(grid.innerHTML, /data-live="true"/);
  answer = 0;
  await all.click();
  assert.deepEqual(toasts.at(-1), ["error", "0 of 2 responding"]);
  assert.equal(meta.textContent, "0 of 2 responding · no reply from 2");
  assert.deepEqual(getProbeHistory(getActiveSource(), second), [0, 0]);
  assert.doesNotMatch(grid.innerHTML, />42<span/);

  const search = elements["proxies-q"];
  search.value = "a.invalid";
  await search.fire("input", { target: search });
  assert.match(meta.textContent, /no reply from 2/);
  answer = null;
  const old = all.click();
  assert.equal(all.disabled, true);
  assert.equal(meta.textContent, "checked 0 of 2 · 0 responding");
  view.resetProxiesViewForSourceChange();
  assert.equal(calls.at(-1), "cancel_idle_measurement");
  answer = 95;
  release();
  await old;
  assert.equal(all.disabled, false);
  assert.doesNotMatch(grid.innerHTML, />95<span/);
  assert.equal(toasts.length, 2);
  assert.deepEqual(calls, [...Array(7).fill("measure_idle_servers"), "cancel_idle_measurement"]);
  search.value = "";
  await search.fire("input", { target: search });

  answer = "reject-b";
  await all.click();
  assert.deepEqual(toasts.at(-1), ["warn", "1 of 2 responded. Couldn't test 1."]);
  assert.equal(meta.textContent, "1 of 2 responding · couldn’t test 1");
  assert.match(grid.innerHTML, /data-skipped/);
  assert.doesNotMatch(grid.innerHTML, /data-no-reply/);
  assert.deepEqual(getProbeHistory(getActiveSource(), second), [0, 0]);
  assert.match(grid.innerHTML, />51<span/);

  const primary = "https://www.gstatic.com/generate_204";
  answer = (key, url) => key === tag && url !== primary ? { delay: 37 }
    : { delay: 0, failure: key === second ? "timeout" : "connection" };
  await all.click();
  assert.equal(meta.textContent, "1 of 2 responding · via backup URL — 1 · timed out — 1");
  assert.match(grid.innerHTML, /data-fallback/);
  assert.match(grid.innerHTML, /The check timed out/);
  assert.deepEqual(getProbeHistory(getActiveSource(), second), [0, 0, 0]);
  await open(tag);
  await choose("test");
  assert.match(toasts.at(-1)[1], /backup URL/);
  answer = () => ({ delay: 0, failure: "connection" });
  await open(tag);
  await choose("test");
  assert.match(grid.innerHTML, /verify the connection/);
  assert.doesNotMatch(grid.innerHTML, /data-fallback/);
  assert.match(toasts.at(-1)[1], /verify the connection/);
  assert.equal(meta.textContent, "0 of 2 responding · timed out — 1 · connection errors — 1");

  liveSession = { processGeneration: 7 };
  liveSnapshot = { proxies: {
    proxy: { type: "Selector", all: ["auto", tag, second], now: tag },
    auto: { type: "Balancer", now: tag },
    [tag]: { type: "Socks", history: [{ time: "new", delay: 48 }] },
    [second]: { type: "Socks", history: [] },
  } };
  answer = (key, url) => key === tag && url !== primary ? { delay: 48 } : { delay: 0, failure: "timeout" };
  await all.click();
  assert.match(meta.innerHTML, /via backup URL — 1 · timed out — 1/);
  assert.match(grid.innerHTML, /data-fallback/);
  assert.match(grid.innerHTML, /The check timed out/);
  assert.equal(liveSnapshot.proxies[tag].issue, undefined);
  // An automatic measurement with the same latency is still a new sample.
  liveSnapshot.proxies[tag].history = [{ time: "next", delay: 48 }];
  await open(second);
  await choose("test");
  assert.doesNotMatch(grid.innerHTML, /data-fallback/);
  liveSession = null;
  const commandCount = calls.length;

  strict = true;
  view.resetProxiesViewForSourceChange();
  await open(tag);
  assert.doesNotMatch(menu.innerHTML, /data-act="test"/);
  assert.equal(all.hidden, true);
  await all.click();
  assert.equal(calls.length, commandCount);
});

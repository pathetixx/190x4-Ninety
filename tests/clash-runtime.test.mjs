import { test } from "node:test";
import assert from "node:assert/strict";

let releaseX;
let selected = "auto";
let closeResult = () => 3;
let probe;
const calls = [];
globalThis.window = {
  __TAURI__: { core: { invoke: async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "clash_test_node") return probe(args);
    if (cmd === "clash_select_proxy") {
      if (args.name === "X") await new Promise(r => { releaseX = r; });
      selected = args.name;
      return;
    }
    if (cmd === "clash_get_proxies") return { proxies: { proxy: { type: "Selector", now: selected } } };
    if (cmd === "clash_close_proxy_connections") return closeResult();
    throw new Error(cmd);
  } } },
};

const { configureClashRuntime, configureProbeUrl, getProxies, selectProxy, testNode } = await import("/lib/clash-api.js");
const token = Object.freeze({ clashPort: 9191, processGeneration: 7 });
let current = token;
configureClashRuntime({ capture: () => current, assertCurrent: t => assert.equal(t, current) });

test("custom Clash port применяется ко всем вызовам", async () => {
  await getProxies();
  assert.equal(calls.at(-1)[1].port, 9191);
});

test("automatic checks use one alternate provider while an explicit target stays fixed", async t => {
  const primary = "https://www.gstatic.com/generate_204";
  const backup = "https://cp.cloudflare.com/generate_204";
  const seen = [];
  probe = ({ port, name, url }) => {
    assert.equal(port, token.clashPort);
    assert.equal(name, "proxy");
    seen.push(url);
    return url === backup ? { delay: 35 } : { delay: 0, failure: "connection" };
  };
  configureProbeUrl(() => primary);
  t.after(() => configureProbeUrl(null));
  assert.equal((await testNode("proxy")).delay, 35);
  assert.equal((await testNode("proxy", { url: primary })).delay, 0);
  assert.equal((await testNode("proxy", { url: backup })).delay, 35);
  assert.deepEqual(seen, [primary, backup, primary, backup]);
});

test("X → Y сериализуется latest-wins и подтверждает selector.now", async () => {
  const x = selectProxy("proxy", "X");
  while (!releaseX) await new Promise(r => setTimeout(r, 0));
  const y = selectProxy("proxy", "Y");
  releaseX();
  assert.equal((await x).stale, true);
  const yr = await y;
  assert.equal(yr.stale, false);
  assert.equal(selected, "Y");
  assert.deepEqual(calls.filter(([cmd]) => cmd === "clash_select_proxy").map(([, a]) => a.name), ["X", "Y"]);
});

test("новый process generation не получает telemetry snapshot старого runtime", async () => {
  const before = calls.filter(([cmd]) => cmd === "clash_get_proxies").length;
  current = Object.freeze({ clashPort: 9191, processGeneration: 8 });
  await getProxies();
  const after = calls.filter(([cmd]) => cmd === "clash_get_proxies").length;
  assert.equal(after, before + 1);
});

test("подтверждённый выбор рвёт живые прокси-соединения", async () => {
  const before = calls.filter(([cmd]) => cmd === "clash_close_proxy_connections").length;
  const r = await selectProxy("proxy", "Z");
  assert.equal(r.stale, false);
  const closes = calls.filter(([cmd]) => cmd === "clash_close_proxy_connections");
  assert.equal(closes.length, before + 1);
  assert.equal(closes.at(-1)[1].port, 9191);
  // The teardown happens strictly after PUT: otherwise the old node's connections would be torn down,
  // and the core would immediately reopen them through it.
  const order = calls.map(([cmd]) => cmd).filter(cmd => cmd === "clash_select_proxy" || cmd === "clash_close_proxy_connections");
  assert.equal(order.at(-2), "clash_select_proxy");
  assert.equal(order.at(-1), "clash_close_proxy_connections");
});

test("closeConnections=false оставляет соединения в покое", async () => {
  const before = calls.filter(([cmd]) => cmd === "clash_close_proxy_connections").length;
  await selectProxy("proxy", "W", { closeConnections: false });
  const after = calls.filter(([cmd]) => cmd === "clash_close_proxy_connections").length;
  assert.equal(after, before);
});

test("сбой разрыва не отменяет уже подтверждённый выбор", async () => {
  closeResult = () => { throw new Error("connections endpoint down"); };
  try {
    const r = await selectProxy("proxy", "V");
    assert.equal(r.stale, false);
    assert.equal(selected, "V");
  } finally {
    closeResult = () => 3;
  }
});

// A background return to "Auto" must not cancel the user's choice, even if
// the user picked a server while the background task was waiting in the queue.
test("фоновая смена не вытесняет выбор пользователя, поставленный после неё", async () => {
  releaseX = null;
  const blocker = selectProxy("proxy", "X");
  while (!releaseX) await new Promise(r => setTimeout(r, 0));
  let checked = false;
  const background = selectProxy("proxy", "auto", {
    background: true,
    closeConnections: false,
    shouldApply: async () => { checked = true; return true; },
  });
  const user = selectProxy("proxy", "Y");
  releaseX();
  await blocker;
  assert.equal((await background).stale, true, "фоновая устарела после выбора пользователя");
  assert.equal(checked, false, "устаревшая фоновая задача не проверяется и не применяется");
  const ur = await user;
  assert.equal(ur.stale, false, "выбор пользователя применён");
  assert.equal(selected, "Y");
});

test("фоновая смена применяется, если выбора пользователя не было", async () => {
  const r = await selectProxy("proxy", "auto", {
    background: true,
    closeConnections: false,
    shouldApply: async () => true,
  });
  assert.equal(r.stale, false);
  assert.equal(selected, "auto");
});

// YouTube video mode (zapret2's googlevideo profile). The modes come with the
// strategy set, so the card must follow the set: the default first, "off" last,
// and a stale or unknown choice falls back to the default instead of breaking a
// launch. Every bundled mode needs a human title in every catalog.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};
globalThis.document = { getElementById: () => null };
globalThis.window = { __TAURI__: { core: { invoke: async () => {} } }, dispatchEvent: () => {} };

const { wsChoice, wsEffective, wsOptions, wsModeKey } = await import("/lib/dpi-view.js");
const CODES = ["ru", "en", "fa", "zh", "ar", "es", "de", "uk", "ja", "fr", "it", "pt", "ko", "pl", "tr"];
const bundled = JSON.parse(readFileSync("src-tauri/dpi/youtube-ws.json", "utf8"));
const SET = { default: bundled.default, modes: bundled.modes.map((m) => m.id) };

test("выбор режима читается безопасно", () => {
  assert.equal(wsChoice("ws-fake"), "ws-fake");
  assert.equal(wsChoice("disabled"), "disabled");
  assert.equal(wsChoice("WS FAKE"), "");
  assert.equal(wsChoice("--lua-init=@x.lua"), "");
  assert.equal(wsChoice(null), "");
});

test("пустой и устаревший выбор ведут к режиму набора по умолчанию", () => {
  assert.equal(wsEffective("", SET), SET.default);
  assert.equal(wsEffective("ws-gone", SET), SET.default);
  assert.equal(wsEffective("disabled", SET), "disabled");
  for (const id of SET.modes) assert.equal(wsEffective(id, SET), id);
  assert.equal(wsEffective("", { default: "", modes: [] }), "");
});

test("карточка: сначала рекомендуемый, в конце «Выключен»", () => {
  const options = wsOptions(SET);
  assert.equal(options[0], SET.default);
  assert.equal(options.at(-1), "disabled");
  assert.deepEqual([...options].sort(), [...new Set([...SET.modes, "disabled"])].sort());
  assert.deepEqual(wsOptions({ default: "", modes: [] }), [], "без режимов карточки нет");
  assert.deepEqual(wsOptions({ default: "disabled", modes: ["ws-fake"] }), ["disabled", "ws-fake"]);
});

test("у каждого режима набора есть название и подсказка во всех каталогах", async () => {
  const keys = [...SET.modes, "disabled"].map((id) => {
    assert.ok(wsModeKey(id), `режим ${id} без ключа перевода — добавьте его в WS_KEYS`);
    return wsModeKey(id);
  });
  for (const code of CODES) {
    const ws = (await import(`/lib/i18n/${code}.js`))[code].dpi.ws;
    for (const key of ["label", "desc"]) assert.equal(typeof ws[key], "string", `${code}: нет dpi.ws.${key}`);
    assert.equal(typeof ws.hint.other, "string", `${code}: нет dpi.ws.hint.other`);
    for (const key of keys) {
      assert.equal(typeof ws.mode[key], "string", `${code}: нет dpi.ws.mode.${key}`);
      assert.equal(typeof ws.hint[key], "string", `${code}: нет dpi.ws.hint.${key}`);
    }
  }
});

// Custom DPI strategies: the Rust checker owns parsing and the allowlist, the
// editor only translates its issue codes. A code the catalog doesn't know would
// reach the user as a raw "dpi.custom.issue.<code>" string, and a limit that
// drifted between Rust and the UI would let the editor promise a slot the
// backend then refuses.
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

const { MAX_CUSTOM_STRATEGIES, splitTokens, argLine, argsToSections, sectionLabel, guessBase } = await import("/lib/dpi-view.js");
const { t } = await import("/lib/i18n/index.js");
const CODES = ["ru", "en", "fa", "zh", "ar", "es", "de", "uk", "ja", "fr", "it", "pt", "ko", "pl", "tr"];

const custom = readFileSync("src-tauri/src/dpi/custom.rs", "utf8");
const dpi = readFileSync("src-tauri/src/dpi.rs", "utf8");

function emittedCodes() {
  const codes = new Set();
  const patterns = [
    /Issue::(?:error|warn)\(\s*"([A-Za-z]+)"/g,
    /custom_issue\(\s*"([A-Za-z]+)"/g,
    /Err\("([A-Za-z]+)"\)/g,
    /\.ok_or\("([A-Za-z]+)"\)/g,
    // A refused --lua-desync maps winws2's DesyncError to its own code.
    /DesyncError::\w+(?:\s+if\s+[^=]+)?\s*=>\s*"([A-Za-z]+)"/g,
  ];
  const commands = dpi.slice(dpi.indexOf("fn custom_issue"), dpi.indexOf("fn strategy_file_name"));
  for (const source of [custom, commands]) {
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) codes.add(match[1]);
    }
  }
  return codes;
}

test("каждый код ошибки своей стратегии есть во всех каталогах", async () => {
  const codes = emittedCodes();
  // The scan must actually see the checker, not silently match nothing.
  for (const known of ["unknown", "managed", "path", "binMissing", "limit", "nameTaken", "noFilter", "json", "descLong", "legacy", "desyncFunc", "luaUnsafe", "blobUnknown", "wsMarker"]) {
    assert.ok(codes.has(known), `не найден код ${known} — изменился разбор custom.rs?`);
  }
  for (const code of CODES) {
    const catalog = (await import(`/lib/i18n/${code}.js`))[code];
    const issues = catalog.dpi.custom.issue;
    for (const issue of codes) {
      assert.equal(typeof issues[issue], "string", `${code}: нет dpi.custom.issue.${issue}`);
    }
    assert.equal(typeof catalog.backend.dpi.customBroken, "string", `${code}: нет backend.dpi.customBroken`);
  }
});

test("лимит своих стратегий в интерфейсе совпадает с бэкендом", () => {
  const match = custom.match(/MAX_CUSTOM_STRATEGIES: usize = (\d+);/);
  assert.ok(match, "в custom.rs нет MAX_CUSTOM_STRATEGIES");
  assert.equal(MAX_CUSTOM_STRATEGIES, Number(match[1]));
  assert.equal(MAX_CUSTOM_STRATEGIES, 3);
});

test("сообщение о лимите подставляет число", async () => {
  for (const code of CODES) {
    const catalog = (await import(`/lib/i18n/${code}.js`))[code];
    assert.match(catalog.dpi.custom.limit, /\{max\}/, `${code}: dpi.custom.limit без {max}`);
    assert.match(catalog.dpi.custom.issue.limit, /\{arg\}/, `${code}: issue.limit без {arg}`);
  }
});

const builtins = JSON.parse(readFileSync("src-tauri/dpi/strategies.json", "utf8"));
const general = builtins.find((s) => s.id === "general");
// A zapret1 strategy saved by an older Ninety: it must still split and label,
// so the user sees it in the editor with the "legacy" problem.
const legacy = JSON.parse(readFileSync("src-tauri/src/dpi/custom_legacy_zapret1.json", "utf8"));

test("секции режутся по --new, а --wf-*-out собирается заново", () => {
  const sections = argsToSections(general.args);
  assert.equal(sections.length, general.args.filter((a) => a === "--new").length + 1);
  assert.ok(!sections.join("\n").includes("--wf-"), "перехват не переносится в секции");
  assert.ok(sections[0].startsWith("%YoutubeWSOptions%"), "голова набора остаётся в первой секции");
  assert.ok(sections.some((text) => text.startsWith("%YoutubeWSProfile%")), "метка видео YouTube открывает свою секцию");
  // A stored strategy keeps its extra interception in the first section.
  assert.equal(argsToSections(["--wf-tcp-out=80", "--filter-tcp=443"], { dropWf: false })[0], "--wf-tcp-out=80\n--filter-tcp=443");
  // zapret1 interception isn't winws2's: it stays in the text for the checker to flag.
  assert.ok(argsToSections(legacy.args).join("\n").includes("--dpi-desync"));
});

test("имя профиля с пробелом переживает текст редактора", () => {
  assert.equal(argLine("--name=Domain Quic"), '--name="Domain Quic"');
  assert.equal(argLine("--filter-tcp=443"), "--filter-tcp=443");
  for (const text of argsToSections(general.args)) {
    for (const line of text.split("\n")) assert.equal(splitTokens(line).length, 1, `строка распалась: ${line}`);
  }
  const all = argsToSections(general.args).flatMap((text) => splitTokens(text));
  assert.deepEqual(all, general.args.filter((a) => a !== "--new" && !a.startsWith("--wf-")));
});

test("подпись секции говорит, какой трафик она берёт", () => {
  const sections = argsToSections(general.args);
  const label = (name) => sectionLabel(sections.find((text) => text.includes(`--name=${name}`) || text.includes(`--name="${name}"`)));
  assert.equal(label("Domain Quic"), `${t("dpi.custom.slotYoutube")} · Domain Quic · UDP 443 · list-general + list-general-user`);
  assert.equal(label("Discord Voice"), "Discord Voice · UDP 19294-19344,50000-50100 · discord,stun");
  assert.equal(label("Discord Media"), "Discord Media · TCP 2053,2083,2087,2096,8443 · discord.media");
  assert.match(label("IP TLS"), /^IP TLS · TCP .+ · ipset$/);
  assert.equal(label("GameFilter TCP"), `GameFilter TCP · TCP ${t("dpi.custom.slotGame")} · ipset`);
  assert.equal(sectionLabel(sections.find((text) => text.startsWith("--template="))), t("dpi.custom.slotTemplate", { name: "h" }));
  assert.equal(sectionLabel("%YoutubeWSProfile%"), t("dpi.custom.slotYoutube"));
  assert.equal(sectionLabel("--lua-desync=fake:blob=fake_default_tls"), t("dpi.custom.slotAll"));
  assert.match(sectionLabel(argsToSections(legacy.args)[0]), /^(TCP|UDP) /);
});

test("импорт узнаёт основу, из которой сделана стратегия", () => {
  const sections = argsToSections(general.args);
  sections[sections.length - 1] = "--filter-udp=27015 --ipset=%LISTS%ipset-all.txt --lua-desync=fake:blob=ACTIVE_GAME:repeats=6";
  assert.equal(guessBase(sections, builtins), "general");
  assert.equal(guessBase(argsToSections(legacy.args), builtins), "", "стратегия zapret1 не похожа ни на одну встроенную");
  assert.equal(guessBase(["--filter-tcp=1 --lua-desync=fake"], builtins), "");
});

test("кавычки из .bat снимаются при разборе", () => {
  assert.deepEqual(splitTokens('--hostlist="%LISTS%list-general.txt" --new'), ["--hostlist=%LISTS%list-general.txt", "--new"]);
  assert.deepEqual(splitTokens('--name="Domain Quic" --filter-udp=443'), ["--name=Domain Quic", "--filter-udp=443"]);
});

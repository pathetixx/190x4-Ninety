// Ninety · The "Routing rules" subsection — UI (ported from the Claude Design handoff).
// Flexible user rules on top of the regional one: domain / IP / process /
// ready list → Through VPN / Direct / Block. Under the list is the "Base": what
// the region and other settings add after the user rules. The source of truth for the rule shape and validation is
// routing-rules.js; serialization into sing-box is singbox.js::customRulesToSingbox;
// storage is options.route.customRules. The live process picker and the connection
// monitor take their data from the backend (clash-api.js / netproc).
//
// Entry point: mountRoutingRules(rootEl, { onChange }) — builds the whole rr block
// inside rootEl. onChange("route.customRules") triggers a reconnect (like other
// route settings) if the connection is active.

import { loadOptions, getOptionsSnapshot, updateOption } from "/lib/options.js";
import {
  newRule, normalizeValue, isValidValue, sanitizeRule, regionRules, splitRuleInput,
  normalizeRuleName, clampRuleName, sameRuleExceptName, RULE_NAME_MAX,
  buildRulesExport, parseRulesImport, mergeImportedRules,
} from "/lib/routing-rules.js";
import { POPULAR_GEOIP, REGION_GEOSITE, parseSetRef, searchSets } from "/lib/rule-sets.js";
import { GEOIP_CODES } from "/lib/rule-set-catalog.js";
import { countryName } from "/lib/country-names.js";
import { openConfirmModal } from "/lib/confirm-modal.js";
import { getActiveSource, nodeTag } from "/lib/singbox.js";
import { listNetworkProcesses, getConnections } from "/lib/clash-api.js";
import { toast } from "/lib/toast.js";
import { localizedInvoke } from "/lib/backend-errors.js";
import { escapeAttr, escapeHtml as esc } from "/lib/esc.js";
import { isContextMenuKey, openPMenu } from "/lib/pmenu.js";
import { t, getLang } from "/lib/i18n/index.js";

// Rule labels come from the i18n catalog (built at runtime for the current language).
const TYPE_LABELS = () => ({
  domain: t("rr.type.domain"), ip: t("rr.type.ip"), process: t("rr.type.process"), set: t("rr.type.set"),
});
const RULE_TYPE_ORDER = ["domain", "ip", "process", "set"];
const MATCH_LABELS = () => ({ suffix: t("rr.match.suffix"), exact: t("rr.match.exact"), keyword: t("rr.match.keyword") });
const ACTION_LABELS = () => ({
  proxy: t("rr.action.proxy"), direct: t("rr.action.direct"), block: t("rr.action.block"),
  node: t("rr.action.node"), warp: t("rr.action.warp"),
});
const RULE_ACTION_ORDER = ["proxy", "direct", "block", "node", "warp"];

// Servers of the active source — targets for the "through a server" action. The tag is computed
// with the same nodeTag as the config builder: the rule stores exactly that, so
// reordering the subscription doesn't break the target. The source may not be ready
// (no subscription, the store isn't warmed up yet) — then just an empty list.
let nodesCache = { at: 0, list: [] };
function availableNodes() {
  const now = Date.now();
  if (now - nodesCache.at < 3000) return nodesCache.list;
  try {
    const src = getActiveSource();
    if (!src) return [];
    const list = src.kind === "sub" ? (src.nodes || []) : [src.profile];
    nodesCache = {
      at: now,
      list: list.filter(Boolean).map((node, i) => ({
        tag: nodeTag(i, node),
        name: String(node?.name || node?.host || "").trim() || `#${i + 1}`,
      })),
    };
    return nodesCache.list;
  } catch {
    nodesCache = { at: now, list: [] };
    return nodesCache.list;
  }
}

// Outbound tag from clash → the action kind for the monitor chip. With multi-exit
// a connection may go to a specific node (tag node-<hash>) — without this expansion
// the monitor would draw it as a regular "through VPN".
function outboundKind(outbound) {
  const raw = String(outbound || "");
  if (raw.startsWith("node-")) return "node";
  return ACTION_LABELS()[raw] ? raw : "proxy";
}

function outboundLabel(outbound) {
  const raw = String(outbound || "");
  if (raw.startsWith("node-")) {
    const hit = availableNodes().find((n) => n.tag === raw);
    return hit ? t("rr.action.nodeNamed", { name: hit.name }) : ACTION_LABELS().node;
  }
  return ACTION_LABELS()[outboundKind(raw)];
}

// Label of a "through a server" rule: the target's name, not an abstract "through a server" —
// otherwise a list of three such rules looks identical.
function actionLabelFor(rule) {
  if (rule?.action !== "node") return ACTION_LABELS()[rule?.action] || ACTION_LABELS().proxy;
  const name = String(rule?.target?.name || "").trim();
  return name ? t("rr.action.nodeNamed", { name }) : ACTION_LABELS().node;
}
const REGION_SHORT = () => ({ ru: t("rr.region.ru"), cn: t("rr.region.cn"), ir: t("rr.region.ir"), tr: t("rr.region.tr"), by: t("rr.region.by") });

/* ── icons (Lucide style, currentColor) ── */
const I = {
  route: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="2.4"/><circle cx="18" cy="5" r="2.4"/><path d="M8.4 19H16a3 3 0 0 0 0-6H8a3 3 0 0 1 0-6h2.6"/></svg>',
  grip: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 2.5 15 0 18M12 3c-2.5 2.5-2.5 15 0 18"/></svg>',
  net: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M6.5 10v3.5h11M17.5 14v-1.5"/></svg>',
  app: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5"/></svg>',
  priority: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4v7a4 4 0 0 0 4 4h11"/><path d="m15 11 4 4-4 4"/></svg>',
  vpn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 4 5v6c0 5 3.5 8.5 8 11 4.5-2.5 8-6 8-11V5Z"/></svg>',
  direct: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  block: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8" stroke-linecap="round"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5v14l12-7z"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  server: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  warp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 10-12h-7l1-8z"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  fileOut: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>',
  fileIn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
};
const TYPE_ICON = { domain: I.globe, ip: I.net, process: I.app, set: I.list };

// A ready list in words: a country with a flag and its name, a site list by its
// name in the catalog. The full reference (geosite:youtube) stays in the tooltip.
function flagImg(code) {
  return '<span class="rr-flag"><img src="/assets/flags/' + escapeAttr(code) + '.svg" alt=""></span>';
}
function setChip(value, cls = "rr-chip") {
  const ref = parseSetRef(value);
  if (!ref) return '<span class="' + cls + '">' + esc(value) + "</span>";
  const title = ' title="' + escapeAttr(value) + '"';
  return ref.kind === "geoip"
    ? '<span class="' + cls + ' rr-chip--set"' + title + ">" + flagImg(ref.name) + esc(countryName(ref.name)) + "</span>"
    : '<span class="' + cls + ' rr-chip--set"' + title + ">" + esc(ref.name) + "</span>";
}

// Country search works both by code and by the name in the interface language.
function searchCountries(query, limit = 60) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return POPULAR_GEOIP.slice();
  const head = [];
  const rest = [];
  for (const code of GEOIP_CODES) {
    const name = countryName(code).toLowerCase();
    if (code === q || name.startsWith(q)) head.push(code);
    else if (code.startsWith(q) || name.includes(q)) rest.push(code);
  }
  return [...head, ...rest].slice(0, limit);
}
const ACTION_ICON = { proxy: I.vpn, direct: I.direct, block: I.block, node: I.server, warp: I.warp };

/* ── helpers ── */
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
// Plural forms from the catalog: plural(n, "pluralRules") → rr.pluralRules.{one|few|many}.
// RU has three forms; other languages are English-like (1 → one, otherwise many).
function plural(n, key) {
  const one = t(`rr.${key}.one`), few = t(`rr.${key}.few`), many = t(`rr.${key}.many`);
  if (getLang() === "ru") {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }
  return n === 1 ? one : many;
}

// A global registry of live mounts — on a repeated mount (re-rendering the Settings
// section) we stop the previous monitor intervals so as not to multiply polling.
let activeInstance = null;

export function mountRoutingRules(rootEl, opts = {}) {
  if (!rootEl) return null;
  // If the section was redrawn — stop the previous monitor.
  if (activeInstance) activeInstance.destroy();

  const onChange = typeof opts.onChange === "function" ? opts.onChange : () => {};
  // hideTitle: the Settings sub-screen already provides the "Routing rules" title in
  // settings-head — we hide the internal .rr-head__title to avoid duplicating it.
  const hideTitle = !!opts.hideTitle;

  // ── state ──
  let rules = loadRules();
  let tab = "rules";
  let monitorPaused = false;
  let monConns = [];
  let monTimer = null;
  let monExpanded = new Set(); // expanded app groups (by process name)
  let dragId = null;

  // modal
  let draft = null;
  let procMode = "pick";
  let escHandler = null;
  // Value validity depends on the match mode (keyword ≠ full domain),
  // so the mode switch must redraw the chips and recompute the preview.
  let repaintValueChips = () => {};

  function loadRules() {
    // A snapshot instead of loadOptions(): the rules get their own clone here, below.
    const r = getOptionsSnapshot().route?.customRules;
    return Array.isArray(r) ? structuredCloneSafe(r) : [];
  }
  function structuredCloneSafe(v) {
    try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
  }

  // Persist + reconnect. Called on any change to the list.
  // We hand over a CLONE: the settings snapshot gets frozen (options.js::commitCache), while `rules`
  // stays the screen's live state, mutated by add/edit/toggle/drag.
  // The clone also rules out feedback — editing the list after commit() must not
  // retroactively change the already saved snapshot.
  // labelOnly — only the rule's label changed: we save and back up as
  // usual, but under a separate path that doesn't require a core restart.
  function commit(silent, labelOnly = false) {
    updateOption("route.customRules", structuredCloneSafe(rules));
    onChange(labelOnly ? "route.customRules.label" : "route.customRules");
    if (!silent) toast(t("rr.rulesUpdated"), "success", 1600);
  }

  /* ── block skeleton ── */
  function buildShell() {
    rootEl.innerHTML = "";
    const block = el("div", "rr-block");

    const o = loadOptions();
    const iso = ["ru", "cn", "ir", "tr", "by"].includes(o.region) ? o.region : null;
    const baseChip = iso
      ? `<span class="rr-base"><span class="rr-base__k">${t("rr.baseKicker")}</span>` +
        `<span class="rr-base__flag"><img src="/assets/flags/${escapeAttr(iso)}.svg" alt=""></span>` +
        `<span>${esc(REGION_SHORT()[iso] || iso)}</span></span>`
      : "";

    const headMain = hideTitle
      ? `<p class="rr-head__sub rr-head__sub--solo">${t("rr.headSubSolo")}</p>`
      : '<div class="rr-head__main">' +
          `<h3 class="rr-head__title">${t("rr.title")}</h3>` +
          `<p class="rr-head__sub">${t("rr.headSub")}</p>` +
        "</div>";

    block.innerHTML =
      '<div class="rr-head rr-head--sub">' +
        headMain +
        '<div class="rr-head__acts">' +
          '<button class="btn btn--ghost" id="rr-export" type="button" title="' + escapeAttr(t("rr.io.exportHint")) + '">' + I.fileOut + esc(t("rr.io.export")) + "</button>" +
          '<button class="btn btn--ghost" id="rr-import" type="button" title="' + escapeAttr(t("rr.io.importHint")) + '">' + I.fileIn + esc(t("rr.io.import")) + "</button>" +
          '<button class="btn btn--primary" id="rr-addbtn" type="button">' + I.route + esc(t("rr.addRule")) + "</button>" +
        "</div>" +
      "</div>" +
      '<div class="rr-bar">' +
        '<div class="seg">' +
          `<button class="seg__btn" id="tab-rules" data-on="true" type="button">${t("rr.tabRules")}</button>` +
          `<button class="seg__btn" id="tab-monitor" data-on="false" type="button">${t("rr.tabConns")}</button>` +
        "</div>" +
        '<span class="rr-bar__spring"></span>' +
        baseChip +
        '<span class="rr-count" id="rr-count"></span>' +
      "</div>" +
      '<div class="rr-priority" id="rr-priority">' + I.priority +
        `<span>${t("rr.priority")}</span></div>` +
      '<div id="rr-listhost"></div>';

    rootEl.appendChild(block);
    block.querySelector("#rr-addbtn").addEventListener("click", () => openModal(null));
    block.querySelector("#rr-export").addEventListener("click", exportRules);
    block.querySelector("#rr-import").addEventListener("click", importRules);
    block.querySelector("#tab-rules").addEventListener("click", () => setTab("rules"));
    block.querySelector("#tab-monitor").addEventListener("click", () => setTab("monitor"));
  }

  const $ = (sel) => rootEl.querySelector(sel);

  /* ═══ RULES FILE: export / import ═══ */
  // The file picker dialog and writing/reading are in the backend (rules_file.rs): the path
  // is chosen by the user, the page doesn't pass paths. While the dialog is open,
  // a repeated press doesn't spawn a second window.
  const invoke = localizedInvoke(window.__TAURI__?.core?.invoke);
  const IMPORT_ERRORS = () => ({
    parse: t("rr.io.errParse"),
    format: t("rr.io.errFormat"),
    newer: t("rr.io.errNewer"),
    tooMany: t("rr.io.errTooMany"),
    empty: t("rr.io.errEmpty"),
  });
  let ioBusy = false;

  async function exportRules() {
    if (ioBusy) return;
    if (!rules.length) {
      toast(t("rr.io.nothing"), "info", 2200);
      return;
    }
    ioBusy = true;
    try {
      const payload = buildRulesExport(rules, {
        regionDetached: !!getOptionsSnapshot().route?.regionDetached,
      });
      const saved = await invoke("routing_rules_export_file", { json: JSON.stringify(payload, null, 2) });
      if (saved) toast(t("rr.io.exported", { n: payload.rules.length }), "success", 2400);
    } catch (e) {
      toast(t("rr.io.exportFailed"), "error", 4200, { desc: String(e) });
    } finally {
      ioBusy = false;
    }
  }

  async function importRules() {
    if (ioBusy) return;
    ioBusy = true;
    try {
      const text = await invoke("routing_rules_import_file");
      if (text == null || !rootEl.isConnected) return;
      const parsed = parseRulesImport(text);
      if (parsed.error) {
        toast(t("rr.io.importFailed"), "error", 4200, { desc: IMPORT_ERRORS()[parsed.error] });
        return;
      }
      // An empty list — just take the file. Otherwise we ask: add the new ones to
      // yours (exchanging sets) or replace entirely (the same rules on
      // all devices).
      let mode = "replace";
      if (rules.length) {
        const choice = await openConfirmModal({
          title: t("rr.io.importTitle"),
          message: t("rr.io.importMessage", { n: parsed.rules.length, m: rules.length }),
          confirmLabel: t("rr.io.append"),
          altLabel: t("rr.io.replace"),
        });
        if (!choice || !rootEl.isConnected) return;
        mode = choice === "alt" ? "replace" : "append";
      }
      const merged = mergeImportedRules(rules, parsed.rules, mode);
      const invalid = parsed.skipped + parsed.dropped;
      const details = [
        merged.duplicates ? t("rr.io.duplicates", { n: merged.duplicates }) : "",
        invalid ? t("rr.io.invalid", { n: invalid }) : "",
      ].filter(Boolean).join(" · ");
      if (mode === "append" && !merged.added) {
        toast(t("rr.io.allPresent"), "info", 2600, { desc: details });
        return;
      }
      rules = merged.rules;
      updateOption("route.customRules", structuredCloneSafe(rules));
      if (mode === "replace") updateOption("route.regionDetached", parsed.regionDetached);
      onChange("route.customRules");
      if (tab === "rules") renderRules();
      toast(t("rr.io.imported", { n: merged.added }), "success", 3000, { desc: details });
    } catch (e) {
      toast(t("rr.io.importFailed"), "error", 4200, { desc: String(e) });
    } finally {
      ioBusy = false;
    }
  }

  /* ═══ RULE LIST ═══ */
  function actionPill(rule) {
    const a = ACTION_LABELS()[rule?.action] ? rule.action : "proxy";
    return '<span class="rr-action rr-action--' + escapeAttr(a) + '"><span class="rr-action__dot"></span>' + esc(actionLabelFor({ ...rule, action: a })) + "</span>";
  }
  function ruleRow(rule, idx) {
    const row = el("div", "rr-rule");
    row.dataset.id = String(rule.id || "");
    row.dataset.enabled = String(rule.enabled !== false);
    row.setAttribute("draggable", "false");

    const ord = String(idx + 1).padStart(2, "0");
    const vals = Array.isArray(rule.values) ? rule.values : [];
    const vis = vals.slice(0, 2);
    const extra = vals.length - vis.length;
    let chips = vis.map((v) => (rule.type === "set" ? setChip(v) : '<span class="rr-chip">' + esc(v) + "</span>")).join("");
    if (extra > 0) chips += '<span class="rr-chip rr-chip--more">+' + extra + " " + esc(t("rr.more")) + "</span>";
    const matchNote = rule.type === "domain" ? '<span class="rr-match">' + esc(MATCH_LABELS()[rule.match] || MATCH_LABELS().suffix) + "</span>" : "";
    // The label is normalized on display too: the rule may have come from a backup or
    // an old version, bypassing sanitizeRule.
    const name = normalizeRuleName(rule.name);
    if (name) row.dataset.named = "true";

    row.innerHTML =
      '<div class="rr-grip" title="' + esc(t("rr.gripTitle")) + '">' + I.grip + '<span class="rr-ord">' + ord + "</span></div>" +
      '<button class="switch" data-on="' + (rule.enabled !== false) + '" data-act="toggle" type="button" aria-label="' + esc(t("rr.enableRule")) + '"></button>' +
      '<span class="rr-type">' + TYPE_ICON[rule.type] + esc(TYPE_LABELS()[rule.type] || rule.type) + "</span>" +
      (name
        ? '<div class="rr-rule__main"><div class="rr-name" dir="auto" title="' + escapeAttr(name) + '">' + esc(name) + "</div>" +
          '<div class="rr-values">' + chips + matchNote + "</div></div>"
        : '<div class="rr-values">' + chips + matchNote + "</div>") +
      actionPill(rule) +
      '<div class="rr-rowacts">' +
        '<button class="rr-iconbtn" data-act="edit" type="button" aria-label="' + esc(t("rr.edit")) + '">' + I.edit + "</button>" +
        '<button class="rr-iconbtn rr-iconbtn--danger" data-act="del" type="button" aria-label="' + esc(t("rr.delete")) + '">' + I.trash + "</button>" +
      "</div>";

    row.querySelector('[data-act="toggle"]').addEventListener("click", () => {
      rule.enabled = rule.enabled === false;
      row.dataset.enabled = String(rule.enabled);
      row.querySelector('[data-act="toggle"]').dataset.on = String(rule.enabled);
      commit();
    });
    row.querySelector('[data-act="edit"]').addEventListener("click", () => openModal(rule));
    row.querySelector('[data-act="del"]').addEventListener("click", () => {
      rules = rules.filter((r) => r.id !== rule.id);
      renderRules(); commit();
    });

    // Right click and the Menu / Shift+F10 key — a menu with the same actions as
    // the row buttons: the actions are performed by the buttons themselves, there's nothing for them to diverge on.
    const openRuleMenu = (anchor, opts) => openPMenu(anchor, [
      { id: "edit", label: t("rr.edit"), icon: I.edit },
      { id: "toggle", label: rule.enabled === false ? t("rr.enableRule") : t("rr.disableRule"), icon: I.check },
      { id: "del", label: t("rr.delete"), icon: I.trash, danger: true },
    ], { ...opts, onSelect: (act) => row.querySelector('[data-act="' + act + '"]')?.click() });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openRuleMenu({ x: e.clientX, y: e.clientY }, { returnFocus: row.querySelector('[data-act="edit"]') });
    });
    row.addEventListener("keydown", (e) => {
      if (!isContextMenuKey(e)) return;
      e.preventDefault();
      openRuleMenu(row, { returnFocus: e.target, focusFirst: true });
    });

    // drag-reorder via the grip
    const grip = row.querySelector(".rr-grip");
    grip.addEventListener("mousedown", () => row.setAttribute("draggable", "true"));
    row.addEventListener("dragstart", (e) => { dragId = rule.id; row.classList.add("is-dragging"); e.dataTransfer.effectAllowed = "move"; });
    row.addEventListener("dragend", () => {
      row.setAttribute("draggable", "false");
      row.classList.remove("is-dragging");
      rootEl.querySelectorAll(".rr-rule").forEach((r) => r.classList.remove("drop-target"));
    });
    row.addEventListener("dragover", (e) => { e.preventDefault(); row.classList.add("drop-target"); });
    row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
    row.addEventListener("drop", (e) => {
      e.preventDefault(); row.classList.remove("drop-target");
      if (!dragId || dragId === rule.id) return;
      const from = rules.findIndex((r) => r.id === dragId);
      const to = rules.findIndex((r) => r.id === rule.id);
      if (from < 0 || to < 0) return;
      const [m] = rules.splice(from, 1);
      rules.splice(to, 0, m);
      renderRules(); commit();
    });
    return row;
  }

  function renderRules() {
    const host = $("#rr-listhost");
    if (!host) return;
    host.innerHTML = "";
    $("#rr-count").textContent = rules.length + " " + plural(rules.length, "pluralRules");
    if (!rules.length) host.appendChild(emptyState());
    else {
      const list = el("div", "rr-list");
      rules.forEach((r, i) => list.appendChild(ruleRow(r, i)));
      host.appendChild(list);
    }
    host.appendChild(baseSection());
  }

  /* ═══ BASE: what fires after the user rules ═══ */
  // The row order is the rule order in the config (singbox.js::buildRoute): Discord
  // past the tunnel, the local network, the region, ads, everything else.
  function baseRow(icon, title, chipsHtml, action, note = "") {
    const row = el("div", "rr-brow");
    row.innerHTML =
      '<span class="rr-brow__ico">' + icon + "</span>" +
      '<span class="rr-brow__main"><span class="rr-brow__title">' + esc(title) + "</span>" +
        (note ? '<span class="rr-brow__note">' + esc(note) + "</span>" : "") + "</span>" +
      '<span class="rr-values">' + chipsHtml + "</span>" +
      actionPill({ action });
    return row;
  }
  function baseSection() {
    const o = loadOptions();
    const region = o.region && o.region !== "other" ? o.region : null;
    const wrap = el("section", "rr-basesec");
    wrap.innerHTML =
      '<div class="rr-basesec__head"><span class="rr-basesec__k">' + I.lock + esc(t("rr.base.kicker")) + "</span>" +
      '<span class="rr-basesec__sub">' + esc(t("rr.base.sub")) + "</span></div>";
    const list = el("div", "rr-baselist");
    const chip = (v) => '<span class="rr-chip">' + esc(v) + "</span>";

    if (o.route?.tunSplitDiscord) {
      list.appendChild(baseRow(I.app, t("rr.base.discord"), chip("Discord.exe") + setChip("geosite:discord"), "direct", t("rr.base.tunOnly")));
    }
    if (o.route?.bypassLan !== false) {
      list.appendChild(baseRow(I.net, t("rr.base.lan"), chip("10.0.0.0/8") + chip("192.168.0.0/16"), "direct"));
    }
    if (region) list.appendChild(regionBlock(o, region));
    if (o.blockAds) {
      list.appendChild(baseRow(I.block, t("rr.base.ads"), setChip("geosite:category-ads-all") + chip("malware") + chip("phishing"), "block"));
    }
    list.appendChild(baseRow(I.vpn, t("rr.base.rest"), "", "proxy"));
    wrap.appendChild(list);
    return wrap;
  }
  function regionBlock(o, region) {
    const box = el("div", "rr-bregion");
    const name = REGION_SHORT()[region] || countryName(region);
    const detached = !!o.route?.regionDetached;
    box.innerHTML =
      '<div class="rr-bregion__head">' + flagImg(region) +
        '<span class="rr-bregion__title">' + esc(t("rr.base.region", { name })) + "</span>" +
        '<span class="rr-bregion__note">' + esc(detached ? t("rr.base.detachedNote") : t("rr.base.regionNote")) + "</span>" +
        '<button class="btn btn--sm" type="button" data-act="region">' +
          (detached ? I.refresh + esc(t("rr.base.attach")) : I.edit + esc(t("rr.base.detach"))) + "</button>" +
      "</div>";
    if (!detached) {
      const sets = [...(REGION_GEOSITE[region] ? [`geosite:${REGION_GEOSITE[region]}`] : []), `geoip:${region}`];
      box.appendChild(baseRow(I.globe, t("rr.type.domain"), '<span class="rr-chip">.' + esc(region) + "</span>", "direct"));
      box.appendChild(baseRow(I.list, t("rr.type.set"), sets.map((v) => setChip(v)).join(""), "direct"));
    }
    box.querySelector('[data-act="region"]').addEventListener("click", () => (detached ? attachRegion() : detachRegion(region)));
    return box;
  }
  // "Make them mine": the region's rules go to the end of yours — exactly where the base
  // used to fire, so routing doesn't change until you touch them.
  function detachRegion(region) {
    rules = [...rules, ...regionRules(region)];
    updateOption("route.customRules", structuredCloneSafe(rules));
    updateOption("route.regionDetached", true);
    onChange("route.customRules");
    renderRules();
    toast(t("rr.base.detachedToast"), "success", 2200);
  }
  async function attachRegion() {
    const moved = rules.filter((r) => r.origin === "region").length;
    if (moved) {
      const ok = await openConfirmModal({
        title: t("rr.base.attachTitle"),
        message: t("rr.base.attachMessage", { n: moved }),
        confirmLabel: t("rr.base.attach"),
      });
      if (!ok || !rootEl.isConnected) return;
    }
    rules = rules.filter((r) => r.origin !== "region");
    updateOption("route.customRules", structuredCloneSafe(rules));
    updateOption("route.regionDetached", false);
    onChange("route.customRules");
    renderRules();
    toast(t("rr.base.attachedToast"), "success", 2200);
  }

  function emptyState() {
    const e = el("div", "rr-empty");
    e.innerHTML =
      '<div class="rr-empty__icon">' + I.priority + "</div>" +
      `<div class="rr-empty__title">${esc(t("rr.emptyTitle"))}</div>` +
      `<div class="rr-empty__text">${esc(t("rr.emptyText"))}</div>` +
      '<button class="btn btn--primary" data-act="add" type="button">' + I.route + esc(t("rr.addRule")) + "</button>";
    e.querySelector('[data-act="add"]').addEventListener("click", () => openModal(null));
    return e;
  }

  /* ═══ ADD/EDIT MODAL ═══ */
  function openModal(existing) {
    draft = existing ? structuredCloneSafe(existing) : newRule();
    procMode = "pick";
    const back = el("div", "rr-modal");
    back.id = "rr-modal";
    back.innerHTML =
      '<div class="rr-modal__backdrop" data-act="close"></div>' +
      '<div class="rr-modal__card" role="dialog" aria-modal="true">' +
        '<div class="rr-modal__head"><div><div class="rr-modal__kicker">' + esc(t("rr.modalKicker")) + '</div>' +
          '<h3 class="rr-modal__title">' + esc(existing ? t("rr.modalEdit") : t("rr.modalNew")) + "</h3></div>" +
          '<button class="rr-modal__close" data-act="close" type="button">' + I.x + "</button></div>" +
        '<div class="rr-modal__body" id="rr-mbody"></div>' +
        '<div class="rr-modal__foot">' +
          `<button class="btn btn--ghost" data-act="close" type="button">${esc(t("rr.cancel"))}</button>` +
          '<button class="btn btn--primary" id="rr-save" data-act="save" type="button">' + I.check + esc(t("rr.save")) + "</button>" +
        "</div>" +
      "</div>";
    document.body.appendChild(back);
    back.querySelectorAll('[data-act="close"]').forEach((b) => b.addEventListener("click", closeModal));
    back.querySelector("#rr-save").addEventListener("click", saveDraft);
    escHandler = (e) => { if (e.key === "Escape") closeModal(); };
    document.addEventListener("keydown", escHandler);
    renderModalBody();
  }
  function closeModal() {
    const m = document.getElementById("rr-modal");
    if (m) m.remove();
    repaintValueChips = () => {};
    if (escHandler) { document.removeEventListener("keydown", escHandler); escHandler = null; }
    draft = null;
  }

  function renderModalBody() {
    const body = document.getElementById("rr-mbody");
    if (!body) return;
    body.innerHTML = "";

    // 0) the optional label — first, before the type: when the type changes the form body
    // is recreated, so the value lives in draft.name, not only in the input.
    const nameField = el("div", "rr-field");
    const nameLabel = el("label", "rr-label", esc(t("rr.fieldName")));
    nameLabel.htmlFor = "rr-name-input";
    const nameInput = el("input", "rr-textinput");
    nameInput.id = "rr-name-input";
    nameInput.type = "text";
    nameInput.dir = "auto";
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameInput.placeholder = t("rr.namePlaceholder");
    nameInput.value = clampRuleName(typeof draft.name === "string" ? draft.name : "");
    // The limit is in characters, as in sanitizeRule; maxlength would count UTF-16 and cut
    // emoji. During IME composition we don't touch it — we wait for it to finish.
    const syncName = (e) => {
      if (e?.isComposing) return;
      if (Array.from(nameInput.value).length > RULE_NAME_MAX) nameInput.value = clampRuleName(nameInput.value);
      draft.name = nameInput.value;
    };
    nameInput.addEventListener("input", syncName);
    nameInput.addEventListener("compositionend", syncName);
    nameField.append(nameLabel, nameInput);
    body.appendChild(nameField);

    // a) type
    const typeField = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldType"))}</div>`);
    const seg = el("div", "rr-seg");
    RULE_TYPE_ORDER.forEach((ty) => {
      const b = el("button", "rr-seg__btn", TYPE_ICON[ty] + "<span>" + esc(TYPE_LABELS()[ty]) + "</span>");
      b.type = "button";
      b.dataset.on = String(draft.type === ty);
      b.addEventListener("click", () => {
        if (draft.type === ty) return;
        draft.type = ty; draft.values = [];
        if (ty === "domain" && !draft.match) draft.match = "suffix";
        renderModalBody();
      });
      seg.appendChild(b);
    });
    typeField.appendChild(seg);
    body.appendChild(typeField);

    // b) values by type
    if (draft.type === "domain") body.appendChild(domainFields());
    else if (draft.type === "ip") body.appendChild(ipFields());
    else if (draft.type === "set") body.appendChild(setFields());
    else body.appendChild(processFields());

    // c) action
    const actField = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldAction"))}</div>`);
    const pick = el("div", "rr-actions-pick");
    const nodes = availableNodes();
    // The server picker field always exists, but is shown only under the
    // "through a server" action: redrawing the whole modal on every click on an action
    // would mean losing values already entered.
    const nodeField = nodeTargetField(nodes);
    RULE_ACTION_ORDER.forEach((a) => {
      const b = el("button", "rr-apick");
      b.type = "button";
      b.dataset.act = a; b.dataset.on = String(draft.action === a);
      b.innerHTML = '<span class="rr-apick__ico">' + ACTION_ICON[a] + '</span><span class="rr-apick__t">' + esc(ACTION_LABELS()[a]) + "</span>";
      b.addEventListener("click", () => {
        draft.action = a;
        if (a !== "node") delete draft.target;
        else if (!draft.target && nodes.length) draft.target = { tag: nodes[0].tag, name: nodes[0].name };
        pick.querySelectorAll(".rr-apick").forEach((x) => { x.dataset.on = String(x.dataset.act === a); });
        syncNodeField(nodeField);
        updateSave();
      });
      pick.appendChild(b);
    });
    actField.appendChild(pick);
    actField.appendChild(nodeField);
    syncNodeField(nodeField);
    body.appendChild(actField);

    updateSave();
  }

  function chipInput(type, placeholder) {
    const wrap = el("div", "rr-chipinput");
    const entry = el("input", "rr-chipinput__entry");
    entry.type = "text"; entry.placeholder = placeholder; entry.setAttribute("spellcheck", "false");
    const repaint = () => {
      wrap.querySelectorAll(".rr-ichip").forEach((c) => c.remove());
      draft.values.forEach((v, i) => {
        const bad = !isValidValue(type, v, draft.match);
        const c = el("span", "rr-ichip" + (bad ? " is-bad" : ""), esc(v) + '<button class="rr-ichip__x" type="button" aria-label="' + esc(t("rr.remove")) + '">' + I.x + "</button>");
        c.querySelector(".rr-ichip__x").addEventListener("click", (ev) => { ev.stopPropagation(); draft.values.splice(i, 1); repaint(); updatePreview(); updateSave(); });
        wrap.insertBefore(c, entry);
      });
    };
    const commitEntry = () => {
      const raw = entry.value.trim();
      if (!raw) return;
      for (const tok of splitRuleInput(type, raw)) {
        if (!draft.values.includes(tok)) draft.values.push(tok);
      }
      entry.value = ""; repaint(); updatePreview(); updateSave();
    };
    entry.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      const inQuotes = type === "process" && (entry.value.slice(0, entry.selectionStart).match(/"/g)?.length || 0) % 2;
      if (e.key === "Enter" || (e.key === "," && !inQuotes)) { e.preventDefault(); commitEntry(); }
      else if (e.key === "Backspace" && !entry.value && draft.values.length) { draft.values.pop(); repaint(); updatePreview(); updateSave(); }
    });
    entry.addEventListener("blur", commitEntry);
    wrap.addEventListener("click", () => entry.focus());
    wrap.appendChild(entry);
    repaint();
    repaintValueChips = repaint;
    return wrap;
  }

  function previewBox() { return el("div", "rr-preview"); }
  function updatePreview() {
    const p = document.querySelector("#rr-mbody .rr-preview");
    if (!p) return;
    const type = draft.type;
    if (!draft.values.length) {
      // Static translations with their own <b> markup and no user input, so they are not escaped.
      p.innerHTML = type === "domain"
        ? t("rr.previewDomain")
        : type === "ip"
          ? t("rr.previewIp")
          : t("rr.previewProcess");
      p.classList.remove("rr-preview--warn");
      return;
    }
    const norm = draft.values.map((v) => ({
      raw: v,
      n: normalizeValue(type, v, draft.match),
      ok: isValidValue(type, v, draft.match),
    }));
    const good = norm.filter((x) => x.ok);
    const bad = norm.filter((x) => !x.ok);
    let html = good.length ? esc(t("rr.previewSavedAs")) + good.map((x) => "<b>" + esc(x.n) + "</b>").join(", ") : esc(t("rr.previewNone"));
    if (bad.length) html += '<br><span class="rr-preview--warn">' + esc(t("rr.previewDropped")) + bad.map((x) => esc(x.raw)).join(", ") + "</span>";
    p.innerHTML = html;
  }

  function domainFields() {
    const f = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldDomains"))}</div><div class="rr-sublabel">${esc(t("rr.subDomains"))}</div>`);
    f.appendChild(chipInput("domain", "youtube.com"));
    const mlabel = el("div", "rr-label"); mlabel.style.marginTop = "4px"; mlabel.textContent = t("rr.matchMode");
    f.appendChild(mlabel);
    const seg = el("div", "rr-seg");
    ["suffix", "exact", "keyword"].forEach((m) => {
      const b = el("button", "rr-seg__btn", "<span>" + esc(MATCH_LABELS()[m]) + "</span>");
      b.type = "button";
      b.dataset.on = String(draft.match === m);
      b.addEventListener("click", () => {
        draft.match = m;
        seg.querySelectorAll(".rr-seg__btn").forEach((x, i) => { x.dataset.on = String(["suffix", "exact", "keyword"][i] === m); });
        repaintValueChips();
        updatePreview();
        updateSave();
      });
      seg.appendChild(b);
    });
    f.appendChild(seg);
    f.appendChild(previewBox());
    queueMicrotask(updatePreview);
    return f;
  }
  function ipFields() {
    const f = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldIps"))}</div><div class="rr-sublabel">${esc(t("rr.subIps"))}</div>`);
    f.appendChild(chipInput("ip", t("rr.ipPlaceholder")));
    f.appendChild(previewBox());
    queueMicrotask(updatePreview);
    return f;
  }
  // A ready list: a choice from the catalog, not input — a name that doesn't exist in
  // the original source can't be downloaded by the core. An empty search shows the popular ones.
  function setFields() {
    let kind = "geosite";
    const f = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldSets"))}</div><div class="rr-sublabel">${esc(t("rr.subSets"))}</div>`);
    const picked = el("div", "rr-setpicked");
    const repaintPicked = () => {
      picked.innerHTML = "";
      if (!draft.values.length) {
        picked.innerHTML = '<span class="rr-setpicked__empty">' + esc(t("rr.setsNone")) + "</span>";
        return;
      }
      draft.values.forEach((v, i) => {
        const c = el("span", "rr-ichip", setChip(v, "rr-ichip__label") + '<button class="rr-ichip__x" type="button" aria-label="' + esc(t("rr.remove")) + '">' + I.x + "</button>");
        c.querySelector(".rr-ichip__x").addEventListener("click", () => { draft.values.splice(i, 1); repaintPicked(); paint(); updateSave(); });
        picked.appendChild(c);
      });
    };
    f.appendChild(picked);

    const seg = el("div", "rr-seg");
    const kinds = { geosite: t("rr.setKind.geosite"), geoip: t("rr.setKind.geoip") };
    const search = el("input", "rr-setsearch__input");
    Object.entries(kinds).forEach(([k, label]) => {
      const b = el("button", "rr-seg__btn", "<span>" + esc(label) + "</span>");
      b.type = "button";
      b.dataset.on = String(kind === k);
      b.addEventListener("click", () => {
        kind = k;
        seg.querySelectorAll(".rr-seg__btn").forEach((x, i) => { x.dataset.on = String(Object.keys(kinds)[i] === k); });
        search.value = "";
        search.placeholder = t(`rr.setSearch.${k}`);
        paint();
      });
      seg.appendChild(b);
    });
    f.appendChild(seg);

    const box = el("div", "rr-picker");
    const head = el("label", "rr-setsearch", I.search);
    search.type = "search";
    search.placeholder = t("rr.setSearch.geosite");
    search.setAttribute("spellcheck", "false");
    search.setAttribute("aria-label", t("rr.fieldSets"));
    head.appendChild(search);
    box.appendChild(head);
    const scroll = el("div", "rr-picker__scroll");
    box.appendChild(scroll);
    f.appendChild(box);

    function paint() {
      const q = search.value;
      const names = kind === "geoip" ? searchCountries(q) : searchSets("geosite", q);
      scroll.innerHTML = "";
      const caption = el("div", "rr-setcaption", esc(q.trim() ? t("rr.setsFound", { n: names.length }) : t("rr.setsPopular")));
      scroll.appendChild(caption);
      if (!names.length) {
        scroll.appendChild(el("div", "rr-picker__state", '<div class="rr-picker__state-text">' + esc(t("rr.setsNothing")) + "</div>"));
        return;
      }
      for (const name of names) {
        const value = `${kind}:${name}`;
        const item = el("div", "rr-proc");
        item.setAttribute("role", "option");
        item.tabIndex = 0;
        item.dataset.checked = String(draft.values.includes(value));
        const label = kind === "geoip" ? countryName(name) : name;
        item.innerHTML =
          '<span class="rr-check">' + I.check + "</span>" +
          '<span class="rr-proc__ico">' + (kind === "geoip" ? flagImg(name) : I.list) + "</span>" +
          '<span class="rr-proc__main"><span class="rr-proc__name">' + esc(label) + '</span><span class="rr-proc__path">' + esc(value) + "</span></span>";
        const toggle = () => {
          const i = draft.values.indexOf(value);
          if (i >= 0) draft.values.splice(i, 1); else draft.values.push(value);
          item.dataset.checked = String(draft.values.includes(value));
          repaintPicked();
          updateSave();
        };
        item.addEventListener("click", toggle);
        item.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
        scroll.appendChild(item);
      }
    }
    search.addEventListener("input", paint);
    repaintPicked();
    paint();
    return f;
  }

  function processFields() {
    const f = el("div", "rr-field", `<div class="rr-label">${esc(t("rr.fieldApp"))}</div>`);
    const sw = el("div", "rr-proc-switch");
    const bPick = el("button", "rr-pickbtn", I.app + esc(t("rr.pickRunning"))); bPick.type = "button";
    const bMan = el("button", "rr-pickbtn", I.edit + esc(t("rr.enterManual"))); bMan.type = "button";
    const sync = () => { bPick.style.opacity = procMode === "pick" ? "1" : "0.55"; bMan.style.opacity = procMode === "manual" ? "1" : "0.55"; };
    bPick.addEventListener("click", () => { procMode = "pick"; sync(); renderProcArea(); });
    bMan.addEventListener("click", () => { procMode = "manual"; sync(); renderProcArea(); });
    sync();
    sw.appendChild(bPick); sw.appendChild(bMan);
    const browse = el("button", "rr-pickbtn", esc(t("rr.browseExe")));
    browse.type = "button";
    const file = el("input");
    file.type = "file";
    file.accept = ".exe";
    file.multiple = true;
    file.hidden = true;
    browse.addEventListener("click", () => file.click());
    file.addEventListener("change", () => {
      if (!sw.isConnected) return;
      const names = Array.from(file.files, (item) => item.name).filter(name => /\.exe$/i.test(name));
      file.value = "";
      if (!names.length) return;
      for (const name of names) {
        if (!draft.values.includes(name)) draft.values.push(name);
      }
      procMode = "manual";
      sync();
      renderProcArea();
      updateSave();
    });
    sw.append(browse, file);
    f.appendChild(sw);
    const area = el("div"); area.id = "rr-procarea"; f.appendChild(area);
    queueMicrotask(renderProcArea);
    return f;
  }
  function renderProcArea() {
    const area = document.getElementById("rr-procarea");
    if (!area) return;
    area.innerHTML = "";
    if (procMode === "manual") {
      area.appendChild(chipInput("process", "Telegram.exe"));
      area.appendChild(previewBox());
      queueMicrotask(updatePreview);
    } else {
      area.appendChild(processPicker());
    }
  }

  function processPicker() {
    const box = el("div", "rr-picker");
    box.innerHTML =
      '<div class="rr-picker__head"><span class="rr-picker__title"><span class="rr-picker__live"></span>' + esc(t("rr.pickerTitle")) + '</span>' +
        '<button class="rr-refresh" data-act="refresh" type="button">' + I.refresh + esc(t("rr.refresh")) + "</button></div>" +
      '<div class="rr-picker__scroll" id="rr-procscroll"></div>';
    const scroll = box.querySelector("#rr-procscroll");
    const refreshBtn = box.querySelector('[data-act="refresh"]');

    const stateBlock = (text) => '<div class="rr-picker__state"><div class="rr-picker__state-text">' + esc(text) + "</div></div>";
    const loading = () => { scroll.innerHTML = '<div class="rr-picker__state"><div class="rr-spinner"></div><div class="rr-picker__state-text">' + esc(t("rr.pickerLoading")) + '</div></div>'; };

    function paint(list) {
      scroll.innerHTML = "";
      if (!list.length) { scroll.innerHTML = stateBlock(t("rr.pickerEmpty")); return; }
      list.forEach((p) => {
        const item = el("div", "rr-proc");
        item.dataset.checked = String(draft.values.includes(p.name));
        item.innerHTML =
          '<span class="rr-check">' + I.check + "</span>" +
          '<span class="rr-proc__ico">' + I.app + "</span>" +
          '<span class="rr-proc__main"><span class="rr-proc__name">' + esc(p.name) + '</span><span class="rr-proc__path">' + esc(p.path || "") + "</span></span>" +
          '<span class="rr-proc__pid">PID ' + esc(p.pid) + "</span>";
        item.addEventListener("click", () => {
          const i = draft.values.indexOf(p.name);
          if (i >= 0) draft.values.splice(i, 1); else draft.values.push(p.name);
          item.dataset.checked = String(draft.values.includes(p.name));
          updateSave();
        });
        scroll.appendChild(item);
      });
    }

    // Watchdog: the backend command must respond, but if it hangs (a panic before
    // the fix / a rare ABI failure), the promise never settles and the spinner hangs
    // forever. A race with a timeout guarantees that the UI always recovers.
    const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const MIN_SPIN = 500; // minimum spinner display, so the loading animation has time to play
    function failState() {
      scroll.innerHTML = "";
      const st = el("div", "rr-picker__state");
      st.innerHTML = `<div class="rr-picker__state-text">${esc(t("rr.pickerFail"))}</div>`;
      const retry = el("button", "rr-refresh", I.refresh + esc(t("rr.retry")));
      retry.type = "button";
      retry.addEventListener("click", () => load());
      st.appendChild(retry);
      scroll.appendChild(st);
    }
    async function load(announce) {
      loading();
      const t0 = performance.now();
      let list;
      try {
        list = await Promise.race([listNetworkProcesses(), timeout(6000)]);
      } catch {
        if (box.isConnected) failState();
        return;
      }
      // The backend often responds within a couple of ms — we let the spinner live at least MIN_SPIN,
      // otherwise instead of the animation there's only a one-frame "twitch" when the content is replaced.
      const left = MIN_SPIN - (performance.now() - t0);
      if (left > 0) await sleep(left);
      if (!box.isConnected) return;
      const arr = Array.isArray(list) ? list : [];
      paint(arr);
      if (announce) {
        toast(t("rr.listUpdated", { n: arr.length, noun: plural(arr.length, "pluralApps") }), "success", 1400);
      }
    }
    refreshBtn.addEventListener("click", () => {
      refreshBtn.classList.add("is-spinning");
      load(true).finally(() => refreshBtn.classList.remove("is-spinning"));
    });
    load();
    return box;
  }

  // The server picker for the "through a server" action. An empty source isn't
  // an input error but an app state (no subscription yet), so instead of
  // an empty select we show a hint and don't allow saving such a rule.
  function nodeTargetField(nodes) {
    const box = el("div", "rr-nodepick");
    if (!nodes.length) {
      box.innerHTML = `<div class="rr-nodepick__hint">${esc(t("rr.nodeNone"))}</div>`;
      return box;
    }
    box.innerHTML = `<div class="rr-label rr-nodepick__label">${esc(t("rr.fieldNode"))}</div>`;
    const sel = el("select", "rr-select");
    sel.setAttribute("aria-label", t("rr.fieldNode"));
    // A previously saved target may have disappeared from the subscription: we add it to
    // the list as a separate item, otherwise the select would silently replace the server with the first
    // in the list, and the user would only find out from the traffic.
    const known = new Set(nodes.map((n) => n.tag));
    const options = [...nodes];
    const targetTag = String(draft.target?.tag || "");
    if (targetTag && !known.has(targetTag)) {
      options.unshift({ tag: targetTag, name: t("rr.nodeMissing", { name: draft.target?.name || "—" }), missing: true });
    }
    for (const node of options) {
      const opt = el("option", null, esc(node.name));
      opt.value = node.tag;
      if (node.tag === targetTag) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      const picked = options.find((n) => n.tag === sel.value);
      draft.target = picked ? { tag: picked.tag, name: picked.missing ? draft.target?.name || "" : picked.name } : null;
      updateSave();
    });
    box.appendChild(sel);
    return box;
  }

  function syncNodeField(field) {
    if (field) field.hidden = draft.action !== "node";
  }

  function updateSave() {
    const save = document.getElementById("rr-save");
    if (!save) return;
    const hasValues = draft.values.some((v) => isValidValue(draft.type, v, draft.match));
    // "Through a server" without a selected target can't be saved: sanitizeRule would silently
    // degrade it to "through VPN", and the rule would do something other than what the user
    // saw at the moment of saving.
    const targeted = draft.action !== "node" || !!String(draft.target?.tag || draft.target?.name || "").trim();
    save.disabled = !hasValues || !targeted;
  }

  function saveDraft() {
    const { rule } = sanitizeRule(draft);
    if (!rule.values.length) return;
    const idx = rules.findIndex((r) => r.id === rule.id);
    // Renaming doesn't change the core config — we don't break the connection for a label.
    const labelOnly = idx >= 0 && sameRuleExceptName(rules[idx], rule);
    if (idx >= 0) rules[idx] = rule; else rules.push(rule);
    closeModal();
    renderRules();
    commit(false, labelOnly);
  }

  /* ═══ CONNECTION MONITOR (grouped by app, Throne-style) ═══ */
  const UNKNOWN_KEY = "__ninety_unknown__"; // bucket for connections without a determined process
  function routeChip(outbound) {
    const kind = outboundKind(outbound);
    return '<span class="rr-action rr-action--' + escapeAttr(kind) + '"><span class="rr-action__dot"></span>' + esc(outboundLabel(outbound)) + "</span>";
  }
  // Group route summary: one dot per distinct outbound.
  function routeDots(conns) {
    const set = [...new Set(conns.map((c) => outboundKind(c.outbound)))];
    return '<span class="rr-appgrp__dots">' +
      set.map((o) => '<span class="rr-dot rr-dot--' + escapeAttr(o) + '" title="' + escapeAttr(ACTION_LABELS()[o]) + '"></span>').join("") +
      "</span>";
  }
  // Grouping connections by process name; named ones go higher, by the number of
  // connections, then alphabetically. The UNKNOWN_KEY bucket is connections without a process.
  function groupConns(conns) {
    const map = new Map();
    for (const c of conns) {
      const key = c.process || UNKNOWN_KEY;
      let g = map.get(key);
      if (!g) { g = { process: c.process || null, path: c.processPath || "", conns: [] }; map.set(key, g); }
      if (!g.path && c.processPath) g.path = c.processPath;
      g.conns.push(c);
    }
    return [...map.values()].sort((a, b) => {
      if (!!a.process !== !!b.process) return a.process ? -1 : 1;
      if (b.conns.length !== a.conns.length) return b.conns.length - a.conns.length;
      return (a.process || "").localeCompare(b.process || "");
    });
  }
  function connSubRow(c) {
    const r = el("div", "rr-csub");
    const host = c.host || c.destinationIP || "—";
    const ipLine = c.host && c.destinationIP ? '<span class="rr-csub__ip">' + esc(c.destinationIP) + "</span>" : "";
    r.innerHTML =
      '<span class="rr-csub__dest"><span class="rr-csub__host">' + esc(host) + "</span>" + ipLine + "</span>" +
      routeChip(c.outbound);
    return r;
  }
  function appGroup(g) {
    const key = g.process || UNKNOWN_KEY;
    const open = monExpanded.has(key);
    const wrap = el("div", "rr-appgrp" + (g.process ? "" : " rr-appgrp--unknown"));
    wrap.dataset.open = String(open);

    const name = g.process || t("rr.noProcess");
    const path = g.path && g.path !== g.process ? '<span class="rr-appgrp__path">' + esc(g.path) + "</span>" : "";
    const head = el("button", "rr-appgrp__head");
    head.type = "button";
    head.innerHTML =
      '<span class="rr-appgrp__chev">' + I.chev + "</span>" +
      '<span class="rr-appgrp__ico">' + I.app + "</span>" +
      '<span class="rr-appgrp__meta"><span class="rr-appgrp__name">' + esc(name) + "</span>" + path + "</span>" +
      routeDots(g.conns) +
      `<span class="rr-appgrp__count" title="${escapeAttr(t("rr.activeConns"))}">` + g.conns.length + "</span>";
    head.addEventListener("click", () => {
      const nowOpen = wrap.dataset.open !== "true";
      wrap.dataset.open = String(nowOpen);
      if (nowOpen) monExpanded.add(key); else monExpanded.delete(key);
    });

    const body = el("div", "rr-appgrp__conns");
    g.conns.forEach((c) => body.appendChild(connSubRow(c)));

    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }
  function renderMonitor() {
    const host = $("#rr-listhost");
    if (!host) return;
    host.innerHTML = "";
    const wrap = el("div", "rr-monitor");
    wrap.dataset.paused = String(monitorPaused);
    wrap.innerHTML =
      '<div class="rr-mon-bar">' +
        '<span class="rr-mon-live"><span class="rr-mon-live__dot"></span>' + (monitorPaused ? t("rr.monPaused") : t("rr.monLive")) + "</span>" +
        '<span class="rr-bar__spring"></span>' +
        '<span class="rr-mon-count" id="rr-moncount"></span>' +
        '<button class="btn btn--sm" id="rr-pausebtn" type="button">' + (monitorPaused ? I.play + esc(t("rr.resume")) : I.pause + esc(t("rr.pause"))) + "</button>" +
      "</div>" +
      '<div class="rr-appgroups" id="rr-conns"></div>';
    host.appendChild(wrap);
    wrap.querySelector("#rr-pausebtn").addEventListener("click", () => { monitorPaused = !monitorPaused; if (monitorPaused) stopMonTimer(); else startMonTimer(); renderMonitor(); });
    paintConns();
    if (!monitorPaused) startMonTimer();
  }
  function paintConns() {
    const host = $("#rr-conns");
    if (!host) return;
    host.innerHTML = "";
    if (!monConns.length) {
      host.innerHTML = `<div class="rr-picker__state"><div class="rr-picker__state-text">${esc(t("rr.noConns"))}</div></div>`;
    } else {
      const groups = groupConns(monConns);
      groups.forEach((g) => host.appendChild(appGroup(g)));
    }
    const cnt = $("#rr-moncount");
    if (cnt) cnt.textContent = monConns.length + " " + plural(monConns.length, "pluralConns");
  }
  async function pollConns() {
    // Stop if the section was redrawn/we left the monitor.
    if (!rootEl.isConnected || tab !== "monitor") { stopMonTimer(); return; }
    try {
      const list = await getConnections();
      if (!rootEl.isConnected || tab !== "monitor") return;
      monConns = Array.isArray(list) ? list : [];
      paintConns();
    } catch {
      // the core may be offline (idle) — just stay silent, show it empty
      monConns = [];
      paintConns();
    }
  }
  function startMonTimer() {
    stopMonTimer();
    pollConns();
    monTimer = setInterval(pollConns, 2000);
  }
  function stopMonTimer() { if (monTimer) { clearInterval(monTimer); monTimer = null; } }

  /* ═══ TABS ═══ */
  function setTab(next) {
    tab = next;
    $("#tab-rules").dataset.on = String(next === "rules");
    $("#tab-monitor").dataset.on = String(next === "monitor");
    $("#rr-priority").hidden = next !== "rules";
    if (next === "rules") { stopMonTimer(); renderRules(); }
    else renderMonitor();
  }

  function destroy() {
    stopMonTimer();
    closeModal();
    if (activeInstance === instance) activeInstance = null;
  }

  // ── init ──
  buildShell();
  setTab("rules");

  const instance = { destroy, refresh: () => { rules = loadRules(); if (tab === "rules") renderRules(); } };
  activeInstance = instance;
  return instance;
}

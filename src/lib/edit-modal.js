// Ninety · Edit Modal for subscriptions and standalone profiles.

import { updateSubscription } from "/lib/subscriptions.js";
import { subscriptionHwid } from "/lib/hwid.js";
import { bindWireguardEditor, wireguardFields } from "/lib/wireguard-editor.js";
import { escapeAttr, escapeHtml } from "/lib/esc.js";
import { t } from "/lib/i18n/index.js";

function intervalLabel(h) {
  const n = Number(h) || 0;
  if (n === 0) return t("add.intervalAuto");
  if (n < 24) return t("edit.intervalH", { n });
  const d = Math.floor(n / 24);
  const r = n % 24;
  return r === 0 ? t("edit.intervalD", { d }) : t("edit.intervalDH", { d, r });
}

let cleanup = null;

function close() {
  document.querySelectorAll(".edit-modal").forEach(el => el.remove());
  if (cleanup) { cleanup(); cleanup = null; }
}

function onKey(e) {
  if (e.key === "Escape") close();
}

function build({ title, fields, onSave }) {
  close();
  const root = document.createElement("div");
  root.className = "edit-modal";
  root.innerHTML = `
    <div class="edit-modal__backdrop"></div>
    <div class="edit-modal__panel" role="dialog" aria-modal="true">
      <header class="edit-modal__head">
        <h3 class="edit-modal__title">${escapeHtml(title)}</h3>
        <button class="edit-modal__close" type="button" aria-label="${escapeAttr(t("edit.close"))}">✕</button>
      </header>
      <div class="edit-modal__body">${fields}</div>
      <footer class="edit-modal__foot">
        <button class="edit-modal__cancel" type="button">${t("edit.cancel")}</button>
        <button class="edit-modal__save" type="button">${t("edit.save")}</button>
      </footer>
    </div>
  `;
  document.body.appendChild(root);

  root.querySelector(".edit-modal__backdrop").addEventListener("click", close);
  root.querySelector(".edit-modal__close").addEventListener("click", close);
  root.querySelector(".edit-modal__cancel").addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  cleanup = () => document.removeEventListener("keydown", onKey);

  const saveBtn = root.querySelector(".edit-modal__save");
  saveBtn.addEventListener("click", async () => {
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;
    root.dataset.saving = "true";
    try {
      if (await onSave(root) !== false && root.isConnected) close();
    } catch {
      console.error("Could not save edited settings");
    } finally {
      delete root.dataset.saving;
      saveBtn.disabled = !!root.querySelector("[role=alert]:not([hidden])");
    }
  });

  // Enter in input → save
  root.querySelectorAll("input[type=text]").forEach(inp => {
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); saveBtn.click(); }
    });
  });

  // Auto-focus the first field
  const first = root.querySelector("input[type=text], input[type=range]");
  if (first) setTimeout(() => first.focus(), 30);
  return root;
}

export function openEditProfile(profile, { commit, reconnects, onToast }) {
  const wg = profile.proto === "wireguard";
  const fields = `
    <label class="edit-modal__field">
      <span class="edit-modal__label">${t("edit.name")}</span>
      <input type="text" id="edit-name" value="${escapeHtml(profile.name || "")}" maxlength="80" autocomplete="off">
    </label>
    ${wg ? wireguardFields(profile) : ""}
    <div class="edit-modal__hint">${escapeHtml(`${profile.host}:${profile.port} · ${(profile.proto || "vless").toUpperCase()}`)}</div>
  `;
  let read;
  const root = build({
    title: t("edit.titleProfile"),
    fields,
    onSave: async () => {
      const name = root.querySelector("#edit-name").value.trim() || profile.name;
      const patch = wg ? read() : {};
      if (!patch) return false;
      if (name === profile.name && !Object.keys(patch).length) return true;
      try {
        if (!await commit({ name, ...patch })) throw new Error("Profile edit rejected");
      } catch {
        onToast?.(t("edit.saveFailed"), "error", 5000);
        return false;
      }
      onToast?.(t("edit.saved"), "success", 1400);
    },
  });
  if (wg) read = bindWireguardEditor(root, profile, reconnects);
}

export function openEditSubscription(sub, { onSaved, onToast } = {}) {
  const interval = sub.updateIntervalMode === "auto" ? 0 : (sub.updateIntervalHours ?? 0);
  const autoUpdate = sub.autoUpdate !== false; // default true
  const hwid = sub.hwid === true;
  const fields = `
    <label class="edit-modal__field">
      <span class="edit-modal__label">${t("edit.name")}</span>
      <input type="text" id="edit-name" value="${escapeHtml(sub.name || "")}" maxlength="80" autocomplete="off">
    </label>
    <div class="edit-modal__row">
      <span class="edit-modal__label">${t("edit.autoUpdate")}</span>
      <span class="switch" id="edit-auto" role="switch" tabindex="0"
            data-on="${autoUpdate ? "true" : "false"}"
            aria-checked="${autoUpdate ? "true" : "false"}"></span>
    </div>
    <label class="edit-modal__field">
      <span class="edit-modal__label">${t("edit.interval")} — <span id="edit-interval-val">${escapeHtml(intervalLabel(interval))}</span></span>
      <input type="range" id="edit-interval" min="0" max="96" step="1" value="${interval}">
    </label>
    <div class="edit-modal__row">
      <span class="edit-modal__label">${t("edit.hwid")}</span>
      <span class="switch" id="edit-hwid" role="switch" tabindex="0"
            data-on="${hwid ? "true" : "false"}"
            aria-checked="${hwid ? "true" : "false"}"></span>
    </div>
    <div class="edit-modal__hint">${t("edit.hwidHint")}</div>
    <div class="edit-modal__row edit-modal__hwid">
      <span class="edit-modal__label">${escapeHtml(t("edit.hwidValue"))}</span>
      <code class="settings-hwid" data-sub-hwid>…</code>
      <button class="btn btn--sm" type="button" data-action="sub-hwid-copy">${escapeHtml(t("settings.general.hwidCopy"))}</button>
    </div>
    <div class="edit-modal__hint">${escapeHtml(sub.url || "")}</div>
  `;
  const root = build({
    title: t("edit.titleSub"),
    fields,
    onSave: (root) => {
      const name = root.querySelector("#edit-name").value.trim() || sub.name;
      const autoUpdate = root.querySelector("#edit-auto").dataset.on === "true";
      const nextHwid = root.querySelector("#edit-hwid").dataset.on === "true";
      const interval = parseInt(root.querySelector("#edit-interval").value, 10) || 0;
      const updateIntervalMode = interval > 0 ? "manual" : "auto";
      updateSubscription(sub.id, {
        name,
        autoUpdate,
        hwid: nextHwid,
        // Dismissing the hint is cleared together with the manual decision: the panel's next
        // response is again allowed to remind about it.
        hwidPromptDismissed: nextHwid,
        updateIntervalMode,
        updateIntervalHours: updateIntervalMode === "manual" ? interval : (sub.serverUpdateIntervalHours ?? null),
      });
      onToast?.(t("edit.saved"), "success", 1400);
      // The server list depends on whether the HWID was sent: changing the flag requires
      // reloading the subscription, otherwise the old request's response stays on screen.
      onSaved?.({ hwidChanged: nextHwid !== hwid });
    },
  });
  // Each provider has its own HWID (see hwid.js): we show exactly the
  // value this subscription's panel will receive — that's the one to tell the provider.
  const hwidRow = root.querySelector(".edit-modal__hwid");
  const hwidValue = subscriptionHwid(sub);
  hwidValue
    .then((value) => { hwidRow.querySelector("[data-sub-hwid]").textContent = value; })
    .catch(() => hwidRow.remove());
  hwidRow.querySelector("[data-action='sub-hwid-copy']").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(await hwidValue);
      onToast?.(t("settings.general.hwidCopied"), "success", 1600);
    } catch (error) {
      onToast?.(t("settings.general.hwidCopyErr", { err: error?.message || error }), "error", 2800);
    }
  });
  const slider = root.querySelector("#edit-interval");
  const valEl = root.querySelector("#edit-interval-val");
  slider.addEventListener("input", () => { valEl.textContent = intervalLabel(slider.value); });
  for (const sw of root.querySelectorAll("#edit-auto, #edit-hwid")) {
    const toggleSw = () => {
      const next = sw.dataset.on !== "true";
      sw.dataset.on = String(next);
      sw.setAttribute("aria-checked", String(next));
    };
    sw.addEventListener("click", toggleSw);
    sw.addEventListener("keydown", (e) => {
      if (e.key === " " || e.key === "Enter") { e.preventDefault(); toggleSw(); }
    });
  }
}

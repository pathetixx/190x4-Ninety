import { escapeAttr, escapeHtml } from "/lib/esc.js";
import { t } from "/lib/i18n/index.js";
import { SPECIAL_PACKETS, usesWarpPackets, wireguardEdit, wireguardValues } from "/lib/wireguard-edit.js";
import { PACKET_LIMITS } from "/lib/wireguard-noise.js";

const LIMITS = {
  mtu: [576, 1500], jc: [1, 128], jmin: [0, 1280], jmax: [1, 1280],
  count: [1, PACKET_LIMITS.count], size: [1, PACKET_LIMITS.size], delay: [0, PACKET_LIMITS.delay],
};

function field(key, label, caption = "", placeholder = "") {
  const numeric = ["mtu", "jc", "jmin", "jmax"].includes(key);
  return `<label class="edit-modal__field">
    <span class="wg-label">${escapeHtml(label)}${caption ? ` <bdi>${caption}</bdi>` : ""}</span>
    <input data-wg="${key}" type="text" dir="ltr" autocomplete="off" spellcheck="false"
      ${numeric ? 'inputmode="numeric"' : ""} placeholder="${escapeAttr(placeholder)}">
  </label>`;
}

export function wireguardFields(profile) {
  const warp = usesWarpPackets(profile);
  const burst = warp
    ? field("count", t("edit.wgCount")) + field("size", t("settings.warp.customSizeTitle"))
      + field("delay", t("settings.warp.customDelayTitle"))
    : field("jc", t("edit.wgCount"), "Jc") + field("jmin", t("edit.wgMin"), "Jmin")
      + field("jmax", t("edit.wgMax"), "Jmax");
  return `
    ${field("mtu", "MTU", "", t("proxies.auto"))}
    <section class="wg-edit">
      <label class="wg-toggle">
        <span>${t("edit.wgNoise")} · ${warp ? "WARP" : "AmneziaWG"}</span>
        <input type="checkbox" role="switch" data-wg="enabled">
        <span class="switch" aria-hidden="true"></span>
      </label>
      <div class="wg-burst">${burst}</div>
      ${warp ? `<div class="wg-note">${t("edit.wgRanges")}</div>` : `
        <details class="wg-special">
          <summary>${t("edit.wgSpecial")} <bdi>I1–I5</bdi></summary>
          ${SPECIAL_PACKETS.map(key => field(key, key.toUpperCase())).join("")}
        </details>`}
      ${profile.wgPrevious ? `<button class="wg-previous" type="button">${t("edit.wgPrevious")}</button>` : ""}
    </section>
  `;
}

function errorText(error, profile) {
  if (error === "invalid") return t("sb.err.nodeInvalid", { name: profile.name || profile.host });
  if (error === "budget") return t("edit.wgBudget");
  if (error === "order") return t("edit.wgOrder");
  if (SPECIAL_PACKETS.includes(error)) return t("edit.wgPacketError", { field: error.toUpperCase() });
  const [min, max] = LIMITS[error];
  return t("edit.wgValue", { min, max });
}

export function bindWireguardEditor(root, profile, reconnects) {
  root.classList.add("edit-modal--wg");
  const controls = [...root.querySelectorAll("[data-wg]")];
  const toggle = root.querySelector("[data-wg=enabled]");
  const save = root.querySelector(".edit-modal__save");
  const errorBox = document.createElement("div");
  errorBox.id = "wg-edit-error";
  errorBox.setAttribute("role", "alert");
  root.querySelector(".edit-modal__foot").before(errorBox);

  function read() {
    root.querySelector(".wg-burst").hidden = !toggle.checked;
    root.querySelector(".wg-toggle .switch").dataset.on = String(toggle.checked);
    const values = {};
    for (const input of controls) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
      values[input.dataset.wg] = input === toggle ? input.checked : input.value.trim();
    }
    const { error, patch } = wireguardEdit(profile, values);
    const key = error === "order" ? "jmax" : error === "budget" ? "delay" : error;
    const bad = controls.find(input => input.dataset.wg === key);
    if (bad) {
      bad.setAttribute("aria-invalid", "true");
      bad.setAttribute("aria-describedby", errorBox.id);
      if (bad.closest("details")) bad.closest("details").open = true;
    }
    errorBox.hidden = !error;
    errorBox.textContent = error ? errorText(error, profile) : "";
    save.disabled = !!error || root.dataset.saving === "true";
    save.textContent = patch?.wgPrevious && reconnects?.() ? t("edit.wgApply") : t("edit.save");
    return patch;
  }

  function fill(values) {
    for (const input of controls) {
      if (input === toggle) input.checked = values.enabled === true;
      else input.value = values[input.dataset.wg] ?? "";
    }
    read();
  }
  fill(wireguardValues(profile));
  root.querySelector(".wg-previous")?.addEventListener("click", () => fill(profile.wgPrevious));
  for (const input of controls) input.addEventListener("input", read);
  return read;
}

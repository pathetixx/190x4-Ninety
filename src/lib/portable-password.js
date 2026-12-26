import { t } from "/lib/i18n/index.js";
import { toast } from "/lib/toast.js";

// The password works either way; without the lock Windows may write it to the
// page file. Returns true if the warning was shown.
export function warnIfPasswordNotLocked(status) {
  if (!status?.passphraseLockRefused) return false;
  toast(t("portable.lockRefusedTitle"), "warn", 9000, {
    desc: t("portable.lockRefusedDesc"),
    group: "portable-password-lock",
  });
  return true;
}

export function requestPortablePassword({ message = t("portable.recoveryPrompt"), creating = false } = {}) {
  const dialog = document.createElement("dialog");
  dialog.className = "confirm-modal__card portable-password";
  dialog.setAttribute("aria-label", t("portable.title"));
  const form = document.createElement("form");
  form.autocomplete = "off";
  const hint = document.createElement("p");
  hint.className = "confirm-modal__message";
  hint.textContent = message;
  form.append(hint);
  function field(label) {
    const input = document.createElement("input");
    input.type = "password";
    input.autocomplete = "off";
    input.required = true;
    input.placeholder = label;
    input.setAttribute("aria-label", label);
    form.append(input);
    return input;
  }
  const password = field(t("portable.title"));
  const repeat = creating ? field(t("portable.confirmPassword")) : null;
  const actions = document.createElement("div");
  actions.className = "confirm-modal__actions";
  function button(type, label, style) {
    const control = document.createElement("button");
    control.type = type;
    control.className = "confirm-modal__btn confirm-modal__btn--" + style;
    control.textContent = label;
    actions.append(control);
    return control;
  }
  const cancel = button("button", t("confirm.cancel"), "ghost");
  button("submit", t("confirm.ok"), "primary");
  form.append(actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    const finish = value => {
      password.value = "";
      if (repeat) repeat.value = "";
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    form.addEventListener("input", () => repeat?.setCustomValidity(""));
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (repeat && repeat.value !== password.value) {
        repeat.setCustomValidity(t("portable.passwordMismatch"));
        repeat.reportValidity();
        return;
      }
      finish(password.value);
    });
    cancel.addEventListener("click", () => finish(null));
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      finish(null);
    });
    dialog.showModal();
    password.focus();
  });
}

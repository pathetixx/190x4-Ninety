import { openConfirmModal } from "/lib/confirm-modal.js";
import { t } from "/lib/i18n/index.js";
import { subscriptionTunnelActive } from "/lib/subscriptions.js";

function unexpectedStop({ state, desired }) {
  return desired === "connected" && (state === "idle" || state === "cleanup_error");
}

// One decision per click, shared by every format and worker in this refresh.
// The decision never changes the saved direct fallback preference.
export async function prepareManualRefresh(getConnection, { all = false } = {}) {
  const start = getConnection();
  const viaTunnel = subscriptionTunnelActive();
  const lost = unexpectedStop(start);
  if (lost) {
    if (start.strict || start.guarded) throw new Error(t("subs.proxyFallbackDisabled"));
    const confirmed = await openConfirmModal({
      title: t("subs.vpnLostTitle"),
      message: all ? t("subs.directRefreshAllWarning") : t("subs.directRefreshWarning"),
      confirmLabel: t("subs.refreshDirect"),
      cancelLabel: t("confirm.cancel"),
      danger: true,
    });
    if (confirmed !== true) return null;
  }

  // Recheck at the point of sending. A newer connection takes precedence
  // over the dialog, and a later outage needs its own confirmation.
  function allowDirect() {
    const live = getConnection();
    if (live.epoch !== start.epoch || live.attempt !== start.attempt || live.guarded) return false;
    if (live.desired === "idle") return live.state === "idle" && live.idleReady;
    if (live.strict) return false;
    if (lost) return unexpectedStop(live);
    // The existing opt-in retry is only valid on the same live session.
    return !!live.session && live.session === start.session;
  }

  return { viaTunnel, allowDirect };
}

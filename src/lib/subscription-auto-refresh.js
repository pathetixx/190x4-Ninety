import { createLatestRunner } from "/lib/async-control.js";

const DEFAULT_INTERVAL_HOURS = 6;

function isDue(sub, now) {
  if (!sub || sub.autoUpdate === false) return false;
  const hours = Number(sub.updateIntervalHours) > 0
    ? Number(sub.updateIntervalHours)
    : DEFAULT_INTERVAL_HOURS;
  return !sub.lastUpdate || now - sub.lastUpdate >= hours * 3600_000;
}

// A stopped core and an intentional disconnect both publish idle. Only the
// latter also changes the network intent. Never infer permission from idle alone.
function currentRoute({ state, desired, epoch, idleReady, session, strict, strictRuntime }) {
  if (state === "idle" && desired === "idle" && idleReady && !strict) {
    return { viaTunnel: false, key: epoch, strict };
  }
  if (state === "connected" && desired === "connected" && session && strict === strictRuntime) {
    return { viaTunnel: true, key: session, strict };
  }
  return null;
}

export function createSubscriptionAutoRefresh({ getConnection, loadSubscriptions, refresh, onRefreshed }) {
  // Keep only IDs in memory. Multiple timer ticks during an outage coalesce,
  // and a manual refresh, interval edit or deletion can supersede a pending job.
  let deferred = null;
  let requested = null;

  const runner = createLatestRunner(async () => {
    const { route, pending } = requested;
    requested = null;
    const stillCurrent = () => {
      const live = currentRoute(getConnection());
      return !!live && live.key === route.key && live.viaTunnel === route.viaTunnel && live.strict === route.strict;
    };
    // Checked inside the mutation queue, before each IPC and before committing.
    // A replacement session may reuse the same local proxy address.
    const allowRequest = proxy => !!proxy === route.viaTunnel && stillCurrent();
    let updated = false;
    for (const id of pending) {
      if (!stillCurrent()) break;
      if (isDue(loadSubscriptions().find(sub => sub.id === id), Date.now())) {
        try {
          await refresh(id, { viaTunnel: route.viaTunnel, allowRequest });
          updated = true;
        } catch (error) {
          if (error?.code === "stale_subscription_route" || !stillCurrent()) break;
          // The proxy may already be gone before the watchdog marks it down.
          if (route.viaTunnel && error?.cause?.transportCode === "fetchTunnel") continue;
          // A panel error waits for the next timer tick, not every reconnect.
          console.warn("sub auto-refresh failed", error?.code || "request_failed");
        }
      }
      pending.delete(id);
    }
    if (updated) onRefreshed();
  });

  function run(route, pending) {
    if (!route || !pending.size) return;
    requested = { route, pending };
    return runner.request();
  }

  function tick() {
    const connection = getConnection();
    const now = Date.now();
    const pending = new Set(loadSubscriptions().filter(sub => isDue(sub, now)).map(sub => sub.id));
    // Strict batches belong to their original session and expire with it.
    deferred = connection.strict ? null : pending;
    return run(currentRoute(connection), pending);
  }

  function onConnected() {
    if (!deferred?.size) return;
    const connection = getConnection();
    if (connection.strict) {
      deferred = null;
      return;
    }
    const route = currentRoute(connection);
    if (route?.viaTunnel) return run(route, deferred);
  }

  return { tick, onConnected };
}

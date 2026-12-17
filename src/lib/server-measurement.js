import { bridgeNeeds, buildIdleProbe } from "/lib/singbox.js";

// An absent or failed live snapshot is never permission to start a direct probe.
export function measurementMode(connection) {
  if (!connection || connection.strict || connection.strictRuntime) return null;
  if (connection.state === "connected" && connection.session) return "live";
  if (connection.state === "idle" && connection.desired === "idle"
      && connection.idleReady && !connection.guarded && !connection.session) return "idle";
  return null;
}

function delayOf(delay) {
  return Number.isInteger(delay) && delay > 0 && delay < 65000 ? delay : 0;
}

// Match the native limits. Naive and TrustTunnel each need a process per
// server. Xray shares a single bridge for the entire batch.
const CONCURRENCY = 24;
const RETRY_CONCURRENCY = 8;
const MAX_BRIDGES = 4;
const SINGLE_AFTER_REJECTIONS = 3;
const MAX_CONSECUTIVE_REJECTIONS = 8;
function* idleBatches(nodes, limit, bridgeLimit) {
  let batch = [], bridges = 0;
  for (const node of nodes) {
    const bridge = node.proto === "naive" || node.proto === "trusttunnel";
    if (batch.length === limit || (bridge && bridges === bridgeLimit)) {
      yield batch;
      batch = [];
      bridges = 0;
    }
    batch.push(node);
    if (bridge) bridges++;
  }
  if (batch.length) yield batch;
}

// Try both halves before subdividing again. A broken cluster at the start of
// a subscription must not consume the recovery budget of unrelated batches.
async function checkIdleBatch(batch, { id, options, timeoutMs, invoke, current }, publish) {
  const queue = [batch];
  let rejected = 0;
  while (queue.length && current()) {
    if (rejected >= MAX_CONSECUTIVE_REJECTIONS) {
      publish(queue.flat(), null);
      return;
    }
    let part = queue.shift();
    // When both halves fail, try one server from each remaining branch.
    // Otherwise a single bad entry in each quarter can exhaust the guard
    // without the engine ever seeing a valid configuration on its own.
    if (rejected >= SINGLE_AFTER_REJECTIONS && part.length > 1) {
      queue.push(part.slice(0, -1));
      part = part.slice(-1);
    }
    const needs = bridgeNeeds(part);
    const ports = Object.values(needs).some(Boolean)
      ? await invoke("plan_bridge_ports", { needs }) : undefined;
    if (!current()) return;
    let spec;
    try { spec = buildIdleProbe(part, options, ports); }
    catch { /* Local validation costs no engine starts. Split below. */ }
    if (spec) {
      let delays;
      try {
        delays = await invoke("measure_idle_servers", { id, spec, timeoutMs });
      } catch (error) {
        if (error !== "probe_rejected" && error !== "invalid_probe") throw error;
        rejected++;
      }
      if (delays) {
        rejected = 0;
        publish(part, delays);
        continue;
      }
    }
    if (part.length === 1) publish(part, null);
    else {
      const mid = Math.floor(part.length / 2);
      queue.push(part.slice(0, mid), part.slice(mid));
    }
  }
}

// The caller owns cancellation and the destination of results. Nothing here
// changes the active source, selection or network intent.
export async function measureServers(request) {
  const { nodes, connection, timeoutMs, testNode, current, onResults, retryUnanswered } = request;
  const mode = measurementMode(connection);
  if (!mode || !current()) return null;
  const unique = [...new Map(nodes.map(node => [node.clashTag, node])).values()];
  const unanswered = [];
  let alive = 0, skipped = 0;

  async function pass(list, limit, retry) {
    let done = 0;
    function publish(batch, delays) {
      if (!current()) return;
      const results = [];
      for (const node of batch) {
        const tag = node.clashTag;
        const raw = delays?.[tag];
        // A failed retry cannot undo the initial, completed attempt.
        const delay = raw == null && !retry ? null : delayOf(raw);
        done++;
        if (!retry && retryUnanswered && delay === 0) {
          // Keep the row pending. Only the final sample goes into history.
          unanswered.push(node);
          continue;
        }
        if (delay === null) skipped++;
        if (delay) alive++;
        results.push({ tag, delay });
      }
      const progress = { done, alive, total: unique.length };
      if (retry) progress.retryTotal = list.length;
      onResults(results, progress);
    }
    if (retry) publish([], null);
    if (mode === "idle") {
      for (const batch of idleBatches(list, limit, retry ? 2 : MAX_BRIDGES)) {
        if (!current()) return;
        await checkIdleBatch(batch, request, publish);
      }
      return;
    }
    let next = 0;
    async function worker() {
      while (current() && next < list.length) {
        const node = list[next++];
        let delay = 0;
        try {
          const result = await testNode(node.clashTag, { timeoutMs, token: connection.session });
          delay = result?.delay;
        } catch (error) {
          if (error?.code === "STALE_RUNTIME") throw error;
        }
        publish([node], { [node.clashTag]: delay });
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  }

  await pass(unique, CONCURRENCY, false);
  if (current() && unanswered.length) {
    await pass(unanswered, Math.min(RETRY_CONCURRENCY, Math.ceil(unanswered.length / 2)), true);
  }
  return current() ? { alive, total: unique.length, skipped } : null;
}

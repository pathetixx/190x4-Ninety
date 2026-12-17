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
const MAX_BRIDGES = 4;
function* idleBatches(nodes) {
  let batch = [], bridges = 0;
  for (const node of nodes) {
    const bridge = node.proto === "naive" || node.proto === "trusttunnel";
    if (batch.length === CONCURRENCY || (bridge && bridges === MAX_BRIDGES)) {
      yield batch;
      batch = [];
      bridges = 0;
    }
    batch.push(node);
    if (bridge) bridges++;
  }
  if (batch.length) yield batch;
}

// The caller owns cancellation and the destination of results. Nothing here
// changes the active source, selection or network intent.
export async function measureServers({
  nodes, connection, id, timeoutMs, options, invoke, testNode, current, onResults,
}) {
  const mode = measurementMode(connection);
  if (!mode || !current()) return null;
  const unique = [...new Map(nodes.map(node => [node.clashTag, node])).values()];
  let done = 0, alive = 0;
  function publish(batch, delays) {
    if (!current()) return;
    const results = batch.map(({ clashTag }) => {
      const delay = delayOf(delays[clashTag]);
      if (delay) alive++;
      done++;
      return { tag: clashTag, delay };
    });
    onResults(results, { done, alive, total: unique.length });
  }

  if (mode === "idle") {
    for (const batch of idleBatches(unique)) {
      if (!current()) return null;
      const needs = bridgeNeeds(batch);
      const ports = Object.values(needs).some(Boolean)
        ? await invoke("plan_bridge_ports", { needs }) : undefined;
      if (!current()) return null;
      const spec = buildIdleProbe(batch, options, ports);
      const delays = await invoke("measure_idle_servers", { id, spec, timeoutMs });
      publish(batch, delays);
    }
  } else {
    let next = 0;
    async function worker() {
      while (current() && next < unique.length) {
        const node = unique[next++];
        let delay;
        try {
          const result = await testNode(node.clashTag, { timeoutMs, token: connection.session });
          delay = result?.delay;
        } catch { /* A missing answer is counted separately from a completed probe. */ }
        publish([node], { [node.clashTag]: delay });
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, unique.length) }, worker));
  }
  return current() ? { alive, total: done } : null;
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfig, buildIdleProbe, nodeTag, parseWireguardConf, wireguardConfText } from "/lib/singbox.js";
import { DEFAULT_OPTIONS } from "/lib/options.js";
import { nodeConfigIssue } from "/lib/node-validation.js";
import { sourceFingerprint } from "/lib/runtime-identity.js";
import { wireguardEdit, wireguardValues, usesWarpPackets } from "/lib/wireguard-edit.js";
import { normalizeFakePacket } from "/lib/wireguard-noise.js";
import { measureServers } from "/lib/server-measurement.js";
import { createSourceMutationController } from "/lib/source-mutations.js";
import { editProfileInStore, initializeProfileStore, loadProfilesFromStore } from "/lib/profile-store.js";

globalThis.window = { __TAURI__: { core: { invoke: async () => "" } } };
const { parseRemoteSubscription } = await import("/lib/subscriptions.js");

const dummy = n => Buffer.alloc(32, n).toString("base64");
const profile = parseWireguardConf([
  "[Interface]", "Address = 192.0.2.1/32", "PrivateKey = " + dummy(1),
  "ListenPort = 12345", "Jc = 3", "Jmin = 15", "Jmax = 80",
  "S1 = 13", "S2 = 14", "S3 = 15", "S4 = 16", "H1 = 21-45", "I1 = <r 16>",
  "HeaderProtectionKey = " + dummy(2), "RandomTrailers = on", "ContentPaddingAddition = 3-9",
  "[Peer]", "PublicKey = " + dummy(3), "Endpoint = 203.0.113.1:2408", "PersistentKeepalive = 25",
  "[Peer]", "PublicKey = " + dummy(4), "Endpoint = [2001:db8::1]:2408",
].join("\n"));
const endpoint = {
  type: "wireguard", tag: "WARP", address: ["192.0.2.10/32"], private_key: dummy(1),
  peers: [{ address: "203.0.113.1", port: 2408, public_key: dummy(2), reserved: [1, 2, 3] }],
};
const fake = {
  enabled: true, count: 3, size: { from: 20, to: 50 }, delay: "3-8",
  header: [1, 2], mode: "random", no_modify: true,
};
const withNoise = packet => ({ ...endpoint, noise: { fake_packet: packet } });
const subscription = (...endpoints) => parseRemoteSubscription(JSON.stringify({ endpoints }));
const built = p => buildConfig({ profile: p, mode: "proxy" }).config.endpoints[0];
const fingerprint = p => sourceFingerprint({ kind: "single", profile: p });
const edit = (p, values) => wireguardEdit(p, { ...wireguardValues(p), ...values });
function apply(p, values) {
  const { patch, error } = edit(p, values);
  assert.equal(error, undefined);
  return { ...p, ...patch };
}

test("editing only tunnel settings preserves all peers and AWG 2/3 parameters through .conf", () => {
  assert.equal(nodeConfigIssue(profile), null);
  assert.equal(usesWarpPackets(profile), false);
  assert.deepEqual(edit(profile, {}), { patch: {} });
  const original = fingerprint(profile);
  const edited = apply(profile, { mtu: "1320", jc: "7", jmin: "0", jmax: "500", i5: "<b 0xaaff><rc 7><rd 3><t>" });
  assert.equal(fingerprint(profile), original);
  assert.notEqual(fingerprint(edited), original);
  assert.equal(edited.awg.i1, profile.awg.i1);
  assert.equal(edited.awg.headerProtectionKey, profile.awg.headerProtectionKey);
  assert.equal(edited.peers, profile.peers);
  assert.deepEqual(Object.keys(edited.wgPrevious).sort(), ["enabled", "i1", "i2", "i3", "i4", "i5", "jc", "jmax", "jmin", "mtu"]);
  const ep = built(edited);
  assert.equal(ep.mtu, 1320);
  assert.equal(ep.noise.amnezia.jc, 7);
  assert.equal(ep.noise.amnezia.jmin, 0);
  assert.equal(ep.noise.amnezia.jmax, 500);
  assert.equal(ep.noise.amnezia.h1, "21-45");
  assert.equal(ep.noise.amnezia.i5, edited.awg.i5);
  assert.equal(ep.peers.length, 2);
  assert.deepEqual(built(parseWireguardConf(wireguardConfText(edited))), ep);
  const restored = apply(edited, edited.wgPrevious);
  assert.equal(fingerprint(restored), original);
  assert.equal("mtu" in built(restored), false);
  const off = apply(edited, { enabled: false, i5: "" });
  assert.equal(built(off).noise.amnezia.jc, undefined);
  assert.equal(built(off).noise.amnezia.i1, profile.awg.i1);
  assert.equal(built(off).noise.amnezia.i5, undefined);
});

test("editor refuses bad numbers, reversed bounds, unsupported tags and directive injection", () => {
  for (const [field, invalid] of Object.entries({
    mtu: ["-1", "575", "1501", "1e3", "1340.5"], jc: ["", "0", "1.5", "129"],
    jmin: ["-1", "20.5"], jmax: ["0", "1281"],
    i1: ["<t>\nJc = 99", "<r -1>", "<b 0xabc>", "<t><r 4093>", "<other 4>", "text", "<t"],
  })) {
    for (const value of invalid) assert.equal(edit(profile, { [field]: value }).error, field);
  }
  assert.equal(edit(profile, { jmin: "81" }).error, "order");
  assert.equal(edit(profile, { jc: "128", jmin: "1280", jmax: "1280", i1: "<r 4096>" }).error, undefined);
});

test("reserved WARP edits keep fake_packet separate from Amnezia and built-in WARP", () => {
  const [p] = subscription(withNoise(fake)).profiles;
  assert.equal(usesWarpPackets(p), true);
  assert.equal(p.fakePacket.count, "3-3");
  assert.equal(p.fakePacket.size, "20-50");
  assert.deepEqual(edit(p, { count: "3" }), { patch: {} });
  const modified = apply(p, { count: "2-4", delay: "0", mtu: "1400" });
  const ep = built(modified);
  assert.deepEqual(ep.peers[0].reserved, [1, 2, 3]);
  assert.deepEqual(ep.noise, { fake_packet: {
    ...fake, header: "AQI=", count: "2-4", size: "20-50", delay: "0-0",
  } });
  assert.deepEqual(built(subscription(ep).profiles[0]), ep);
  assert.deepEqual(built(apply(modified, modified.wgPrevious)), built(p));
  const off = apply(modified, { enabled: false });
  assert.equal(built(off).noise, undefined);
  assert.deepEqual(built(apply(off, { enabled: true })), ep);
  assert.equal(edit(p, { count: "5-2" }).error, "count");
  assert.equal(edit(p, { delay: "1001" }).error, "budget");
  const [plain] = subscription(endpoint).profiles;
  assert.equal(built(plain).noise, undefined);
  assert.ok(built(apply(plain, { enabled: true })).noise.fake_packet);
  const options = structuredClone(DEFAULT_OPTIONS);
  Object.assign(options.warp, { enabled: true, noisePreset: "default", mode: "chain" });
  const warpInfo = { private_key: dummy(5), peer_public_key: dummy(6), local_ipv4: "192.0.2.3", client_id: "AQID" };
  const endpoints = buildConfig({ profile: modified, mode: "proxy", options, warpInfo }).config.endpoints;
  assert.equal(endpoints.find(e => e.tag === "warp").noise.fake_packet.count, "1-3");
  assert.equal(endpoints.find(e => e.tag === "proxy").noise.fake_packet.count, "2-4");
});

test("invalid or conflicting optional packet settings cannot take down a subscription", () => {
  for (const fields of [
    { enabled: false }, { enabled: "true" }, { count: -1 }, { count: "1-65" }, { size: 1501 },
    { size: { from: 12, to: 5 } }, { delay: "0-10000" }, { delay: 1.5 }, { header: "?" },
    { header: [256] }, { header: [1, -1] }, { no_modify: 1 }, { mode: {} },
  ]) {
    const body = subscription(withNoise({ ...fake, ...fields }));
    assert.equal(body.skipped, 0);
    assert.equal(body.profiles.length, 1);
    assert.deepEqual(built(body.profiles[0]), built(subscription(endpoint).profiles[0]));
  }
  const amnezia = { jc: 3, jmin: 10, jmax: 50 };
  const conflict = { ...endpoint, noise: { amnezia, fake_packet: fake } };
  const both = subscription(conflict, { ...conflict, peers: [{ ...endpoint.peers[0], reserved: undefined }] });
  assert.equal(both.skipped, 1);
  assert.equal(both.profiles.length, 1);
  assert.deepEqual(built(both.profiles[0]).noise, { amnezia });
  assert.equal(normalizeFakePacket({ ...fake, unexpected: true }).unexpected, undefined);
});

test("a mixed batch keeps distinct packet settings, coalesces equivalents and measures each eligible row", async () => {
  const { profiles, skipped } = subscription(
    withNoise(fake), withNoise({ ...fake, count: "3-3" }), withNoise({ ...fake, count: 4 }),
    withNoise({ ...fake, count: "bad" }), endpoint,
  );
  assert.equal(skipped, 0);
  assert.equal(profiles.length, 3);
  const source = { kind: "sub", nodes: profiles };
  const live = buildConfig({ source, mode: "proxy" }).config.endpoints;
  const nodes = profiles.map((node, i) => ({ ...node, clashTag: nodeTag(i, node) }));
  assert.deepEqual(buildIdleProbe(nodes, DEFAULT_OPTIONS).endpoints, live);
  const summary = await measureServers({
    nodes, connection: { state: "idle", desired: "idle", session: null, idleReady: true },
    options: DEFAULT_OPTIONS, timeoutMs: 4000, current: () => true, onResults: () => {},
    invoke: async (cmd, { spec }) => {
      assert.equal(cmd, "measure_idle_servers");
      assert.deepEqual(spec.endpoints, live);
      return Object.fromEntries(spec.endpoints.map(e => [e.tag, 35]));
    },
  });
  assert.deepEqual(summary, { alive: 3, total: 3, skipped: 0 });
});

test("only a saved change to the running tunnel reconnects, and a refused write leaves it intact", async () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  let revision = 1, reconnects = 0, reject = false;
  let stored = { profiles: [{ ...profile, id: "a" }, { ...profile, id: "b" }] };
  await initializeProfileStore({
    storage: globalThis.localStorage,
    invoke: async (command, args) => {
      if (command === "profile_store_load") return { store: stored, revision };
      assert.equal(command, "profile_store_replace");
      assert.equal(args.expectedRevision, revision);
      if (reject) throw new Error("test write refusal");
      stored = args.store;
      return { revision: ++revision };
    },
  });
  const source = id => ({ kind: "single", profile: loadProfilesFromStore().find(p => p.id === id) });
  const noop = () => {};
  const controller = createSourceMutationController({
    getActiveSource: () => source("a"), getSource: (_, id) => source(id), getState: () => "connected",
    resetEffectiveNode: noop, resetProxiesView: noop, refreshProfiles: noop, syncTray: noop,
    reconnect() {
      assert.equal(source("a").profile.mtu, stored.profiles[0].mtu);
      reconnects++;
      return true;
    },
  });
  const change = (id, patch) => controller.run([{ kind: "single", id }], () => editProfileInStore(id, patch));
  await change("a", { name: "Home" });
  await change("b", edit(profile, { mtu: "1290" }).patch);
  assert.equal(reconnects, 0);
  const update = edit(profile, { mtu: "1350", jc: "7" }).patch;
  reject = true;
  assert.equal((await change("a", update)).result, false);
  assert.equal(reconnects, 0);
  assert.equal(source("a").profile.mtu, profile.mtu);
  assert.equal(source("a").profile.wgPrevious, undefined);
  reject = false;
  assert.equal((await change("a", update)).result, true);
  assert.equal(reconnects, 1);
  assert.equal(stored.profiles[0].wgPrevious.mtu, "");
  const p = stored.profiles[0];
  await change("a", edit(p, p.wgPrevious).patch);
  assert.equal(reconnects, 2);
  assert.equal(stored.profiles[0].name, "Home");
  assert.equal(stored.profiles[1].mtu, 1290);
  assert.equal(stored.profiles[0].mtu, profile.mtu);
  assert.equal(values.has("ninety.profiles.v1"), false);
});

import { nodeConfigIssue } from "/lib/node-validation.js";
import { normalizeFakePacket, PACKET_LIMITS, packetRange } from "/lib/wireguard-noise.js";

export const SPECIAL_PACKETS = ["i1", "i2", "i3", "i4", "i5"];

export function usesWarpPackets(profile) {
  return !!profile.fakePacket || !!profile.peers?.some(peer => peer.reserved !== undefined);
}

// This allowlist is also the undo record. Never snapshot peers, keys, or the
// entire awg object (which can contain a header protection key).
export function wireguardValues(profile) {
  const mtu = profile.mtu ? String(profile.mtu) : "";
  if (usesWarpPackets(profile)) {
    const packet = profile.fakePacket;
    return {
      mtu, enabled: packet?.enabled === true,
      count: packet?.count ?? "2-5", size: packet?.size ?? "20-60", delay: packet?.delay ?? "8-20",
    };
  }
  const awg = profile.awg || {};
  const values = {
    mtu, enabled: awg.jc > 0, jc: String(awg.jc || 4),
    jmin: String(awg.jc ? awg.jmin ?? 0 : 20), jmax: String(awg.jc ? awg.jmax ?? 0 : 60),
  };
  for (const key of SPECIAL_PACKETS) values[key] = awg[key] || "";
  return values;
}

// Match the packet tags supported by the pinned wireguard-go fork. Disallow
// line breaks so a pasted packet cannot add a directive to an exported .conf.
function validSpecialPacket(spec) {
  if (spec === "") return true;
  if (spec.length > 32768 || /[\r\n]/.test(spec)) return false;
  let length = 0;
  const tags = /<([^<>]+)>[ \t]*/gy;
  while (tags.lastIndex < spec.length) {
    const tag = tags.exec(spec);
    if (!tag) return false;
    const [type, arg, extra] = tag[1].trim().split(/\s+/);
    if (extra !== undefined) return false;
    if (type === "t" && arg === undefined) length += 4;
    else if (type === "b" && /^(?:0x)?(?:[a-f0-9]{2})+$/i.test(arg || "")) {
      length += arg.replace(/^0x/i, "").length / 2;
    } else if (["r", "rc", "rd"].includes(type) && /^\d+$/.test(arg) && Number(arg) > 0) {
      length += Number(arg);
    } else return false;
    if (length > 4096) return false;
  }
  return length > 0;
}

const integer = (value, min, max) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;

// Build a new candidate before touching shared profile-store snapshots.
// Only effective edits produce a patch, so renaming cannot materialize
// defaults, invalidate identity caches, or restart a running tunnel.
export function wireguardEdit(profile, values) {
  const before = wireguardValues(profile);
  const patch = {};
  if (values.mtu !== before.mtu) {
    if (values.mtu !== "" && !integer(values.mtu, 576, 1500)) return { error: "mtu" };
    if (Number(values.mtu) !== Number(before.mtu)) patch.mtu = Number(values.mtu);
  }
  if (usesWarpPackets(profile)) {
    if (values.enabled) {
      for (const [key, limit] of Object.entries(PACKET_LIMITS)) {
        const range = packetRange(values[key], limit);
        if (!range || (key !== "delay" && !range.to)) return { error: key };
      }
      const packet = normalizeFakePacket({
        ...(profile.fakePacket || { mode: "random" }), enabled: true,
        count: values.count, size: values.size, delay: values.delay,
      });
      if (!packet) return { error: "budget" };
      if (!before.enabled || Object.keys(PACKET_LIMITS).some(k => packet[k] !== before[k])) {
        patch.fakePacket = packet;
      }
    } else if (before.enabled) {
      patch.fakePacket = { ...profile.fakePacket, enabled: false };
    }
  } else {
    const changes = {};
    if (values.enabled) {
      if (!integer(values.jc, 1, 128)) return { error: "jc" };
      if (!integer(values.jmin, 0, 1280)) return { error: "jmin" };
      if (!integer(values.jmax, 1, 1280)) return { error: "jmax" };
      if (Number(values.jmin) > Number(values.jmax)) return { error: "order" };
      for (const key of ["jc", "jmin", "jmax"]) {
        if (!before.enabled || Number(values[key]) !== Number(before[key])) changes[key] = Number(values[key]);
      }
    } else if (before.enabled) {
      Object.assign(changes, { jc: 0, jmin: 0, jmax: 0 });
    }
    for (const key of SPECIAL_PACKETS) {
      if (values[key] === before[key]) continue;
      const value = values[key].trim();
      if (!validSpecialPacket(value)) return { error: key };
      if (value !== before[key]) changes[key] = value;
    }
    if (Object.keys(changes).length) patch.awg = { ...profile.awg, ...changes };
  }
  if (Object.keys(patch).length) {
    if (nodeConfigIssue({ ...profile, ...patch })) return { error: "invalid" };
    patch.wgPrevious = before;
  }
  return { patch };
}

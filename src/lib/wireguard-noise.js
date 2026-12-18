// The pinned core accepts integers, "from-to" strings and Range objects.
// Keep one representation in the profile so equivalent subscriptions deduplicate.
export const PACKET_LIMITS = { count: 64, size: 1500, delay: 10000 };

export function packetRange(value, max) {
  let from, to;
  if (typeof value === "number") {
    from = to = value;
  } else if (typeof value === "string") {
    if (value.length > 32) return null;
    const match = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
    if (!match) return null;
    from = Number(match[1]);
    to = Number(match[2] ?? match[1]);
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    ({ from, to } = value);
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > max) return null;
  return { from, to };
}

// A subscription must not be able to stall a whole batch of probes. Reserve
// at least half the four-second sweep timeout for the handshake and request.
export function normalizeFakePacket(raw) {
  if (raw?.enabled !== true) return null;
  const count = packetRange(raw.count, PACKET_LIMITS.count);
  const size = packetRange(raw.size, PACKET_LIMITS.size);
  const delay = packetRange(raw.delay === "" ? 0 : raw.delay ?? 0, PACKET_LIMITS.delay);
  if (!count?.to || !size?.to || !delay || (count.to - 1) * delay.to > 2000) return null;
  const range = r => r.from + "-" + r.to;
  const packet = { enabled: true, count: range(count), size: range(size), delay: range(delay) };
  if (raw.mode != null) {
    if (typeof raw.mode !== "string" || raw.mode.length > 64) return null;
    packet.mode = raw.mode;
  }
  if (raw.no_modify != null) {
    if (typeof raw.no_modify !== "boolean") return null;
    packet.no_modify = raw.no_modify;
  }
  // Go's []byte accepts a base64 string or a byte array. Never forward a
  // malformed header or arbitrary nested fields to the strict config reader.
  if (raw.header != null) {
    try {
      let bytes;
      if (typeof raw.header === "string" && raw.header.length <= 344) {
        bytes = atob(raw.header);
      } else if (Array.isArray(raw.header) && raw.header.length <= 256
          && raw.header.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        bytes = String.fromCharCode(...raw.header);
      } else return null;
      if (bytes.length > 256) return null;
      if (bytes.length) packet.header = btoa(bytes);
    } catch { return null; }
  }
  return packet;
}

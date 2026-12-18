// Use a different provider for the second attempt, even for a custom primary.
export const DEFAULT_PROBE_URL = "https://www.gstatic.com/generate_204";
const BACKUP_PROBE_URL = "https://cp.cloudflare.com/generate_204";

export function fallbackProbeUrl(primary) {
  const host = new URL(primary).hostname.toLowerCase().replace(/\.$/, "");
  return host === "gstatic.com" || host.endsWith(".gstatic.com") ? BACKUP_PROBE_URL : DEFAULT_PROBE_URL;
}

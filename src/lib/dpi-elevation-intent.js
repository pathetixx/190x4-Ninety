import { STORAGE_KEYS } from "./storage-policy.js";

// Before a UAC relaunch the intent to enable DPI or DNS must be saved in advance:
// a successful Rust relaunch terminates the current process immediately, so a write
// after invoke would never run. On cancel/error we restore the previous value.
export async function persistDpiIntentForRelaunch({
  getEnabled,
  setEnabled,
  backup,
  relaunch,
  servers,
  storage = globalThis.localStorage,
}) {
  const previous = !!getEnabled();
  const key = STORAGE_KEYS.dpiDohIp;
  const previousServers = servers == null ? null : storage.getItem(key);
  let started = false;
  try {
    if (servers != null) storage.setItem(key, servers);
    setEnabled(true);
    await backup();
    started = await relaunch();
    return started;
  } finally {
    if (!started) {
      setEnabled(previous);
      if (servers != null) {
        if (previousServers == null) storage.removeItem(key);
        else storage.setItem(key, previousServers);
      }
      await backup();
    }
  }
}

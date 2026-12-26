export const STARTUP_CONNECT_MODES = ["off", "restore", "always"];

// Whether to connect on a regular (manual) launch per the "On launch" setting.
// restore — only if the VPN was connected when Ninety was closed: a manual
// "Disconnect" writes "off", and the next launch stays without the VPN.
export function startupConnectRequested({ setting, lastState }) {
  if (setting === "always") return true;
  if (setting === "restore") return lastState === "on";
  return false;
}

export function startupRuntimePlan({ autoconnect, resume, dpiEnabled, dohEnabled, mode, tunSplitDiscord }) {
  const vpnWanted = !!autoconnect || !!resume?.vpn;
  const tunWanted = mode === "tun";
  const dpiPaused = tunWanted && !tunSplitDiscord;
  const dpiWanted = !!dpiEnabled && !dpiPaused;
  const dohWanted = !!dohEnabled && !tunWanted;
  return {
    vpnWanted,
    tunWanted,
    dpiWanted,
    dohWanted,
    // A paused engine already satisfies the OTA intent. Run the normal
    // readiness check to retire the journal and unlock periodic backups.
    shouldRun: vpnWanted || dpiWanted || dohWanted || (!!resume?.dpi && dpiPaused) || !!resume?.doh,
  };
}

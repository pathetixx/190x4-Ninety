# Troubleshooting

Start with the **Logs** screen. It is the main place to diagnose imports, engine startup, bridges, routing, WARP, updater state and cleanup.

Do not post private subscription URLs, UUIDs, passwords, tokens, private keys, WARP account/device data or full configs in public issues.

## Before opening an issue

1. Update to the latest release from GitHub Releases.
2. Reproduce with the smallest setup you can: one source, one mode, one changed setting.
3. Check the **Logs** screen.
4. Sanitize logs and screenshots.
5. Include Ninety version, Windows version, install type, mode and source type.

Useful report template:

```text
Ninety version:
Windows version:
Install type: NSIS .exe / MSI / dev build
Connection mode: Proxy / System proxy / VPN · TUN / WARP-only
Source type: subscription / standalone profile / WARP-only
Protocol/transport, if relevant:
Steps to reproduce:
Expected result:
Actual result:
Sanitized logs or screenshots:
```

## App does not start

- Try launching from the Start menu again after a few seconds.
- Check whether antivirus or endpoint security blocked the executable.
- If this happened after an update, install the latest `.exe` or `.msi` from Releases.
- Include Windows version and install type in the issue.

## Installer or update problems

- Prefer the latest `.exe` installer for normal desktop installation.
- Use MSI only when your environment needs MSI deployment.
- Disconnect before manually installing over an active TUN/WARP session.
- If the in-app updater fails, check whether your current network blocks GitHub or the configured update endpoint.
- Do not edit release `latest.json` locally or ask users to replace it manually.

## Import does not work

- Check whether the source is a subscription URL, standalone profile link, Clash config (YAML or JSON), sing-box or Xray config (JSON), TrustTunnel `.toml` endpoint, WireGuard/AmneziaWG `.conf` or OpenVPN `.ovpn`.
- For Clash, look for a top-level `proxies` list with actual server entries. Ninety supports VLESS, VMess, Trojan, Shadowsocks, Hysteria2, TUIC v5, AnyTLS and plain SOCKS5. Entries that require an unsupported transport, a plugin or another server as a dialer are skipped. Ninety keeps its own groups, DNS and routing rules.
- If the file contains only `proxy-providers`, use the trusted provider's direct subscription URL. Ninety does not open files or follow links referenced by the config. Only URL subscriptions refresh automatically. A failed refresh or a response without usable servers leaves the previous list in place.
- Servers that repeat across a config are imported once. Panels list every server on its own and then again inside a balancer config, so the count can be lower than the number of entries in the file.
- Some panels serve a subscription as a ZIP archive of profile files. Ninety says so instead of showing an empty subscription: download the archive, unpack it and add the `.conf` from inside.
- A fragment subscription can yield more servers than the panel has: those panels generate a fresh random WebSocket path for every config, so the entries are not identical and are not merged.
- Try importing one link first before pasting a multi-link list.
- Remove unrelated text around the link.
- Do not share the real subscription URL publicly. Replace hostnames, IDs and credentials with placeholders.

## Subscription refresh fails

- Confirm the subscription URL still works outside Ninety without exposing it publicly.
- Check whether refresh is enabled for that subscription.
- If connected, try refreshing once while connected and once after disconnecting.
- Direct fallback is opt-in. If it is disabled, Ninety should not silently retry subscription refresh directly.
- Attach sanitized Logs output.

## Subscription shows only "Enable HWID parameter"

- The panel counts devices and did not get a device identifier. Enable "Send HWID" for that subscription in its edit dialog, or accept the prompt Ninety shows after the refresh, then refresh again.
- A `404` from a panel that otherwise works is the same case.
- If the panel reports that the device limit is reached, free a slot in the panel or ask the subscription owner. A new identifier does not help: it takes another slot.

## Connected but no internet

- Identify the mode: Proxy, System proxy, VPN · TUN or WARP-only.
- In Proxy mode, verify the app/browser is configured to use Ninety's local proxy.
- In System proxy mode, check whether the affected app respects Windows proxy settings.
- In VPN · TUN mode, check DNS, routing rules, kill switch and other VPN clients.
- Try a different node or WARP endpoint if available.
- Check **Logs** for engine startup, bridge and DNS messages.

## System proxy was not restored

- Disconnect from Ninety if it is still connected.
- Check Windows proxy settings manually.
- Look for restore or cleanup messages in **Logs**.
- Mention whether another proxy/VPN tool was running at the same time.

## TUN mode fails or UAC was cancelled

- TUN requires elevation. If UAC is cancelled, the mode cannot start.
- Switch back to Proxy or System proxy before retrying.
- Check whether another VPN client, firewall or endpoint security product is active.
- Include the exact point where elevation failed and sanitized Logs output.

## VPN · TUN stays on "Checking" and nothing loads

If Windows forwards traffic between networks (IP forwarding is on for the adapter that leads to the internet), the core's own connections loop back into the tunnel. sing-box then opens thousands of connections, uses noticeable CPU and passes almost no data. This is usually left over from sharing the PC's internet connection.

Ninety warns about it when connecting in VPN · TUN, and **Diagnostics** shows the affected adapter with a **Copy command** button. Run the copied command in PowerShell as administrator and restart the computer. To do the same by hand:

```powershell
Get-NetIPInterface | Where-Object Forwarding -eq Enabled
Set-NetIPInterface -InterfaceAlias 'Ethernet' -AddressFamily IPv4 -Forwarding Disabled
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters' -Name IPEnableRouter -Value 0
```

Replace `Ethernet` with the adapter name from the first command. Ninety never changes these settings itself: forwarding may be needed on purpose (Hyper-V, WSL, Mobile hotspot). If you need it, use Proxy or System proxy mode, which are not affected.

Whatever the cause, Ninety also watches how many connections the core holds. If it stays in the thousands, Ninety warns that connections are looping and records it in the Diagnostics timeline.

## WARP registration or scan issues

- Check **Settings -> WARP** first.
- Confirm WARP is registered before testing WARP-only mode.
- Endpoint scans can fail on restricted, unstable or captive networks.
- Do not post WARP keys, account IDs, device data or backup state publicly.

## DNS issues

- Try a minimal setup without custom routing rules.
- Check whether DNS differs between Proxy/System proxy and VPN · TUN mode.
- If only one app fails, it may be bypassing the Windows proxy or using its own DNS behavior.
- Include the selected mode and sanitized Logs output.

## Routing rules behave unexpectedly

- Disable custom rules and retest with defaults.
- Re-enable one rule at a time.
- Check rule type: domain, IP/subnet or process.
- Check action: through VPN, direct or block.
- TUN mode can apply routing differently from Proxy/System proxy because traffic enters the engine differently.
- Use the connections monitor to confirm which process or destination is actually active.

## DPI tools fail to start or stop

- Revert recent DPI tool changes and reconnect.
- Avoid changing DPI tools, TUN mode and kill switch at the same time while debugging.
- Driver cleanup may require reconnecting or restarting the app.
- Public reports should describe the symptom and state, not detailed bypass instructions.

## Kill switch blocks traffic

- Disable kill switch if the UI is reachable.
- Disconnect and reconnect using System proxy or Proxy mode first.
- Check whether another firewall or endpoint security product is managing similar rules.
- Include sanitized Logs output and the active mode.

## Logs to collect

Useful logs are:

- import or subscription errors;
- engine startup and shutdown messages;
- bridge startup errors for xray, NaiveProxy or TrustTunnel;
- WARP registration or scan messages;
- routing and DNS warnings;
- update errors.

Before sharing logs publicly, remove:

- subscription URLs;
- UUIDs, passwords and access tokens;
- private keys;
- WARP account/device data;
- real private server addresses;
- personally identifying paths or account names.

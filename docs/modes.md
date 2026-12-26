# Connection modes and safety notes

Ninety is a Windows networking client. The selected mode changes how traffic enters the local engines and how much Windows networking state the app has to touch.

Ninety does not make a provider, server or configuration safe by itself. Treat imported profiles, subscriptions and logs as sensitive data.

## Proxy

Proxy mode starts local proxy listeners on `127.0.0.1`. Apps that support SOCKS or HTTP proxy settings can be pointed at Ninety manually.

Use it when:

- you want the smallest system impact;
- you only need selected apps to use Ninety;
- you are testing a profile or subscription without changing Windows proxy settings.

Admin rights: not normally required.

What can break:

- apps that are not configured to use the local proxy will keep using the network directly;
- browser or app proxy settings can point to the wrong local port;
- DNS behavior depends on the app and the selected profile.

Diagnostics: open the **Logs** screen and check startup, import, bridge and connection messages.

## System proxy

System proxy mode configures the Windows user-level system proxy to point at Ninety's local proxy. This is the recommended default for many desktop users.

Use it when:

- you want browsers and many desktop apps to follow the Windows proxy setting;
- you do not want full TUN routing;
- you want a default that usually does not require elevation.

Admin rights: not normally required.

What can break:

- some apps ignore the Windows system proxy;
- a crash or external tool can leave Windows proxy state different from what you expect;
- a proxy auto-config (PAC) script or automatic proxy detection set in Windows takes priority over the manual proxy in many browsers;
- dial-up, PPPoE and Windows VPN connections keep their own proxy settings: Ninety sets the proxy for the regular network connection only;
- corporate, school or managed Windows policy can override proxy settings.

Diagnostics: open **Logs**, then verify Windows proxy settings if traffic does not recover after disconnect.

## VPN · TUN

VPN · TUN mode routes system traffic through a TUN interface. This mode changes more Windows networking state than Proxy or System proxy mode.

Use it when:

- you need apps that do not support proxy settings to use the tunnel;
- you need routing rules to apply closer to system traffic;
- you understand that elevation and driver/runtime components may be involved.

Admin rights: required. Ninety may ask for UAC elevation when entering or restoring TUN mode.

What can break:

- UAC cancellation prevents TUN from starting;
- driver, firewall, antivirus or endpoint security software can block TUN setup;
- routing, DNS or kill switch settings can make traffic look offline;
- another VPN client can conflict with the TUN interface or routes.

Diagnostics: open **Logs** first. If TUN was cancelled at UAC, switch back to Proxy or System proxy and retry only after checking the selected settings.

## WARP-only

WARP-only mode can run without a normal profile or subscription when WARP is registered and enabled in settings. Ninety builds the runtime route around the WARP/WireGuard state.

Use it when:

- you want to test WARP without importing a subscription;
- you need a clean baseline before adding profiles or routing rules;
- you are debugging WARP registration or endpoint scanning.

Admin rights: depends on the selected connection mode. WARP-only with VPN · TUN still requires elevation.

What can break:

- WARP must be registered before it can be used;
- endpoint scans can fail on restricted or unstable networks;
- changing WARP settings while connected may require a reconnect.

Diagnostics: check **Settings -> WARP** and the **Logs** screen. Do not post WARP account, device or key material publicly.

## DPI tools

DPI tools are separate compatibility tools for specific network conditions. They can update strategy/list data, manage runtime helper state and clean up driver state.

Use them only when:

- normal Proxy, System proxy or VPN · TUN mode does not behave correctly on the current network;
- you can test carefully and revert the setting if it makes the connection worse.

Admin rights: may be required depending on the selected action and driver state.

### Secure DNS (DoH)

For DNS alone, disconnect, select **Proxy** and leave **Connect** alone. In **DPI Bypass**, choose a resolver under **Secure DNS (DoH)** and turn on its switch. Allow the administrator restart if prompted. The main bypass switch can stay off. Secure DNS is off by default and remembers its own switch across launches.

**Active** means DNS capture is running. The counter shows how many queries received a reply through DoH during this session, including negative answers. It excludes server checks, retries and delivery failures. Changing the server list or restarting DNS resets the count. If it stays at zero, check whether your browser has its own encrypted DNS or a cached answer. Successful DNS resolution alone does not guarantee access to a site.

Enter up to six comma-separated servers in priority order. A bare domain, IPv4 or IPv6 address uses HTTPS on port 443 at `/dns-query`. Use a full HTTPS URL for a custom path or port. Omit credentials, query strings and fragments. The certificate must match the name or IP you enter. Windows resolves server names before capture starts. Ninety keeps those addresses for the session and still verifies the original name.

The selected resolver receives ordinary outbound UDP/53 queries from apps across Windows, including apps with their own plain UDP resolver. Single-label names, common local suffixes such as `.local` and `.lan`, reverse lookups, loopback, TCP DNS and apps using their own encrypted DNS keep their original path. Corporate domains with public suffixes can still go to the selected resolver. Leave this option off on networks that require private DNS.

Ninety checks the list in parallel, shows response times and uses the first working server. If a replacement list fails, the current session continues. A transport failure, invalid response or SERVFAIL triggers a retry on the next server that passed the startup check. The working backup becomes active. If all fail, Ninety returns a DNS error without resending that request in plaintext. Switching to TUN (including Discord split routing) pauses Secure DNS until you leave TUN. Stopping bypass or running automatic strategy selection keeps Secure DNS running. Windows adapter settings stay unchanged.

### YouTube video

The DPI engine is zapret2 (`winws2`) with the Flowseal strategy set. Besides the strategy itself, the set has a separate profile for the servers that deliver YouTube video. **YouTube video** picks how it works:

- **Standard** — the set's default: the start of the connection is split into parts sent out of order;
- **Enhanced** — the same with more parts, for when video still stalls;
- **With a decoy packet** — a decoy packet first, then the shuffled parts;
- **Off** — no separate profile, YouTube video goes through the selected strategy.

The list comes with the strategy set, so a strategy update can add or change modes. The choice applies at once, also to automatic strategy selection and to custom strategies.

### Custom strategies

**Strategies → Custom strategy** saves up to three strategies of your own, in the same format as the built-in ones: a name, a description, an experimental flag and the winws2 arguments split into sections (profiles) by `--new`.

- **Base** copies the sections of a built-in strategy into the editor. Change only the sections you need: winws2 takes the first matching section from the top, and the rest keep working as in the base. A changed section is marked, and it can be restored from the base. Section labels show the profile name (`--name`), its filters and lists.
- **Full text** edits the whole strategy at once. It accepts winws2 parameters, a line or a whole `.bat` file from Flowseal zapret 2.x, or JSON in the built-in format (`name`, `desc`, `experimental`, `args`). **Import** reads such a file and recognises the built-in strategy it was made from; **To file** and **Copy JSON** export the strategy in the same format.
- Bypass actions are `--lua-desync=function:key=value` calls of the reviewed functions from the bundled Lua scripts (`zapret-antidpi.lua` and the YouTube video scripts). The `--lua-init` lines they need are added automatically. Your own Lua code or files, `luaexec`, `orchestrate` and similar are rejected: winws2 runs with administrator rights.
- Fake payloads are blobs: a name from the built-in strategies (`tls_google`, `quic_google` and others), `--blob=name:@file.bin` with a file from the strategy set, or a short hex value `--blob=name:0x…`. Lists are limited to the app's own list files.
- `--template=name` declares a reusable block in its own section, and `--import=name` pulls it into a later one, as in the Flowseal files. `%YoutubeWSOptions%` and `%YoutubeWSProfile%` mark where the YouTube video profile goes; the **YouTube video** mode fills them in.
- `--wf-tcp-out`/`--wf-udp-out` interception is assembled from the section filters, so a section on a new port gets its packets. Explicit `--wf-*-out` ports are kept only where filters can't imply them (`*` or negated filters).
- Options that write or read arbitrary files or replace the WinDivert filter (`--debug`, `--wf-raw`, `--pidfile`, `--hostlist-auto`, `--lua-gc` and similar) are rejected.
- Strategies for the previous engine (zapret1: `--dpi-desync`, `--wf-tcp` and the like) are recognised and refused with a hint to rebuild them from a built-in strategy. A custom strategy saved by an earlier Ninety stays in the list marked as made for the previous engine until you rebuild or delete it.
- The paths, the game filter, the **Where the bypass applies** setting and the active VPN server exclusion are applied to a custom strategy exactly as to a built-in one.
- The editor checks the parameters as you type and shows the final winws2 command. **Check with winws2** runs `winws2 --dry-run` with that command; it needs administrator rights, otherwise the parameters are checked at launch. Custom strategies are not part of automatic strategy selection.

**Exclusions** accept domains, IP addresses and subnets. Addresses go to a separate IP list, because winws2 matches the domain list by host name only.

What can break:

- helper tools can fail to start or stop cleanly;
- driver cleanup can affect active networking until you reconnect;
- combining DPI tools with TUN mode can be confusing if you change several settings at once.

Diagnostics: open the DPI screen and **Logs**. Public bug reports should describe the symptom and selected app mode, not detailed operational bypass recipes.

## Kill switch

Kill switch is designed to block traffic when Ninety cannot keep the intended protected state. It uses Windows networking controls and should be treated as a safety feature with real system impact.

Use it when:

- you understand how to recover if traffic is blocked;
- you have tested your selected mode and routing rules first;
- you need stricter behavior on disconnect or failure.

Admin rights: may be required because the feature touches Windows filtering state.

What can break:

- traffic can remain blocked if the app is interrupted during a state change;
- another firewall or security product can conflict with the rules;
- Proxy mode expectations can differ from TUN mode expectations;
- NaiveProxy and TrustTunnel servers set by a domain name resolve it through the Windows DNS client, which the kill switch blocks. Use a server with an IP address, or keep LAN bypass on with the router as the DNS server. XHTTP and mKCP servers resolve their address through the direct DNS from settings when it is set by an IP address.

Diagnostics: open **Logs**, disable kill switch from settings if possible, and reconnect. If traffic is still blocked, include sanitized logs in a bug report.

## What to include in reports

When opening an issue, include:

- Ninety version;
- Windows version;
- install type: NSIS `.exe`, MSI or development build;
- connection mode;
- source type: subscription, standalone profile or WARP-only;
- sanitized logs or screenshots.

Do not post subscription URLs, UUIDs, passwords, tokens, private keys, WARP account/device data or full configs publicly.

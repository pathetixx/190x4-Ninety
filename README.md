<div align="center">

![Ninety](./docs/banner.png)

[![Release](https://img.shields.io/github/v/release/pathetixx/190x4-Ninety?label=release&color=C0304A)](https://github.com/pathetixx/190x4-Ninety/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/pathetixx/190x4-Ninety/build.yml?event=push&label=build)](https://github.com/pathetixx/190x4-Ninety/actions)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-1d1d24)](#installation)
[![License](https://img.shields.io/badge/license-MIT-6B6B72)](./LICENSE)

# Ninety

**A free, open-source VPN client for Windows. Bring your own subscription or config — Ninety connects, picks the fastest server, routes traffic by site or program and shows exactly where the connection breaks.**

No ads, no telemetry, no account.

**[⬇ Download for Windows](https://github.com/pathetixx/190x4-Ninety/releases/latest)** · [Portable](https://github.com/pathetixx/190x4-Ninety/releases/latest) · [Website](https://pathetixx.github.io/190x4-Ninety/) · [AlternativeTo](https://alternativeto.net/software/ninety/about/) · [Русский](./README.ru.md) · **English** · [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [Code signing policy](./CODE_SIGNING_POLICY.md)

</div>

---

![Home](./docs/home.png)

## Why Ninety?

Ninety is a native Windows client for the sing-box ecosystem, built with Tauri 2 and Rust. It handles subscriptions, individual profiles, WARP, TUN mode, routing rules, DPI compatibility tools, logs and tray controls from one interface.

Many networking clients stop after generating a `config.json` and showing a green “Connected” label. Ninety keeps track of what is actually happening. It starts and stops helper processes cleanly, restores Windows proxy settings, shows the node that was really selected, removes temporary configs and protects sensitive local data where Windows allows it.

When something breaks, you get diagnostics instead of guesswork.

> Ninety is a networking client, not an anonymity guarantee. Your privacy still depends on the server, provider, configuration and operating-system environment you use.

## Highlights

| Area | What Ninety does |
| --- | --- |
| **Connection modes** | Local proxy, Windows system proxy and full **VPN · TUN** mode. UAC appears only when TUN actually needs elevation; Ninety can also start elevated at login. On an open Wi-Fi outside your trusted list it can switch to TUN by itself and put the previous mode back once the network is safe again. |
| **Sources** | Imports subscription URLs, individual proxy links, Clash (YAML or JSON), sing-box and Xray configs (JSON), TrustTunnel `.toml` endpoints, WireGuard/AmneziaWG `.conf` files and single-file OpenVPN `.ovpn` profiles. Any of these also work as the body of a subscription URL. Clipboard import is built in, while deep links remain optional. |
| **Device limits** | Subscriptions from panels that count devices can send a per-subscription device identifier. The switch is off by default, the identifier is derived one way from a machine value, and it is shown, copied or changed in Settings. |
| **Node control** | Server grid with country flags, live delay checks, automatic selection, favourites, tray switching and tracking of the node currently used by the connection. |
| **Protocols** | VLESS, VMess, Trojan, Shadowsocks, Hysteria2, Hysteria, TUIC, AnyTLS, Mieru, SOCKS, NaiveProxy, TrustTunnel, WireGuard/AmneziaWG, OpenVPN and WARP. |
| **Bridges** | XHTTP runs through xray-core. NaiveProxy and TrustTunnel use local SOCKS sidecars, with sing-box remaining the central router. |
| **Routing** | LAN bypass, regional routing, custom rules for domains, IP addresses and processes, plus ad, malware and phishing rule sets. A rule can send its traffic through a specific server or through WARP instead of the shared tunnel. Rules can be exported to a file and imported on another PC. Active connections can be inspected from the app. |
| **Diagnostics** | Every target is probed twice — directly and through the tunnel — so blocking, throttling and services that refuse the server address are told apart. The screen also traces the path to the server on ICMP and TCP, checks DNS, IPv6 and the external address for leaks, and keeps a timeline of connection incidents. Any address can be checked by hand, step by step. |
| **Quality engine** | Measures real throughput instead of treating ping as the whole story. It can re-test the channel, change nodes, apply masking, move to a server on a different transport, rescan WARP or recommend reconnecting. |
| **DPI tools** | A separate section for DPI compatibility tools, strategy and list updates, up to three custom strategies (start from a built-in one and change only the sections you need, import and export as JSON), driver cleanup and automatic exclusions for VPN node addresses. |
| **Privacy** | Strict TUN can pin one server, remove direct exceptions and hold a session-scoped WFP block if the tunnel dies. Ninety can also launch the free Mullvad Browser after connection. |
| **Desktop UX** | Tray controls, in-app updates, session restore after an update, themes with an increased-contrast mode, onboarding, a message form that reaches the developer straight from the About screen, 15 languages and RTL layouts for فارسی / العربية. |

## Screenshots

| Servers | Profiles |
|------|---------|
| ![Servers](./docs/nodes.png) | ![Profiles](./docs/profiles.png) |
| **Diagnostics** | **Channel quality** |
| ![Diagnostics](./docs/diagnose.png) | ![Channel quality](./docs/quality.png) |
| **DPI tools** | **Routing** |
| ![DPI tools](./docs/dpi.png) | ![Routing](./docs/routing.png) |
| **Logs** | **Settings** |
| ![Logs](./docs/logs.png) | ![Settings](./docs/settings.png) |

## Supported protocols and transports

**Protocols:** VLESS · VMess · Trojan · Shadowsocks · Hysteria2 · Hysteria · TUIC · AnyTLS · Mieru · SOCKS · NaiveProxy · TrustTunnel · WireGuard/AmneziaWG · OpenVPN · WARP

**Transports and options:** Reality · TLS with uTLS fingerprints · XHTTP · WebSocket · gRPC · HTTP/2 · HTTPUpgrade · QUIC · mKCP · TCP · TLS fragmentation · padding · mixed-case SNI · mux

NaiveProxy and TrustTunnel run through their own local clients and expose SOCKS bridges to sing-box. XHTTP uses xray-core when necessary. In the UI, they still behave like regular profiles with one source and one connection state.

## Installation

Grab the latest installer from [**Releases**](https://github.com/pathetixx/190x4-Ninety/releases):

- `Ninety_X.Y.Z_x64-setup.exe` — the installer. Recommended for most people.
- `Ninety_X.Y.Z_windows-x64-portable.zip` — the portable version. Unzip anywhere and run; profiles and settings stay in the `NinetyData` folder next to the program, and updates install in one click.
- `Ninety_X.Y.Z_x64_en-US.msi` — MSI package for managed deployments.

Requirements: **Windows 10 / 11 x64**.

Updates are downloaded from inside the app. When a VPN connection is already active, Ninety can check for updates and download them through the tunnel.

## Quick start

1. Open Ninety and press **+**.
2. Paste a subscription URL or an individual config link such as `vless://`, `vmess://`, `trojan://`, `ss://`, `hysteria2://`, `tuic://`, `anytls://`, `mierus://`, `naive+https://` or `tt://`.
3. Choose a connection mode:
   - **System proxy** — the default option. It does not require administrator rights and works with browsers and many desktop applications.
   - **Proxy** — starts a local SOCKS/HTTP proxy on `127.0.0.1`. Applications must be configured manually.
   - **VPN · TUN** — sends system traffic through the tunnel and requires elevation.
4. Click the central disc to connect. Click it again to disconnect.

**Clash subscriptions.** Paste the subscription URL to keep the server list up to date automatically. For a one-time import, open a `.yaml`, `.yml` or `.json` file or paste its contents. Ninety imports supported servers from `proxies` and uses its own server selection, routing and DNS. It skips groups, rules and external `proxy-providers`.

If the connection does not start, open **Logs** first. The log screen shows startup, bridge and routing errors without making you search through application folders.

## Command-line flags

Ninety adds these flags itself; you don't need to pass any of them for normal use.

| Flag | What it does |
|---|---|
| `--autostarted` | Launch at Windows sign-in: the window stays in the tray and Ninety connects automatically. The sign-in task runs `Ninety.exe --autostarted --elevated`. |
| `--elevated` | Marks a process that has already been relaunched as administrator, so the UAC prompt is not shown again. It does not connect on its own. |
| `--connect` | Connects right after startup with the window visible. Added when a connection required a relaunch as administrator. |
| `--wait-parent=<PID>` | The new process waits up to 30 seconds for the previous one to exit. Used after a relaunch as administrator and after a portable update. |
| `--ci-smoke` | Release build check. Ignored unless `NINETY_CI_SMOKE=1` is set; its destructive part is skipped if profiles already exist. Not for normal use. |

Config and subscription links passed as arguments (for example `vless://…` or `naive+https://…`) are imported the same way as links opened from a browser.

## Documentation

For users:

- [Modes](./docs/modes.md) — Proxy, System proxy, VPN · TUN, WARP-only mode, DPI tools and the kill switch.
- [Troubleshooting](./docs/troubleshooting.md) — checks you can run, logs worth collecting and information that should never be posted publicly.
- [Privacy](./docs/privacy.md) — local data, sensitive fields, logs, WARP state and known limitations.
- [Strict tunnel and protected browser](./docs/strict-privacy.md) — fail-closed routing, Mullvad Browser integration and the limits of VPN/IP reputation hiding.
- [Routing](./docs/routing.md) — LAN bypass, regional rules, custom routing, DNS and the connection monitor.
- [Diagnostics](./docs/diagnostics.md) — the reachability matrix, manual address checks, the trace, leak checks and the incident timeline.

About the project:

- [Architecture](./docs/architecture.md) — frontend, Rust backend, sidecars, updater and CI engine injection.
- [Security](./SECURITY.md) — how to report vulnerabilities and other sensitive problems.
- [Code signing policy](./CODE_SIGNING_POLICY.md) — release provenance, signing roles and which artifacts are covered.
- [Contributing](./CONTRIBUTING.md) — what to include in issues and pull requests.
- [CI and security-gates](./docs/CI.md) — required checks, permissions, audits and SBOM. Written in Russian.

Release development:

- [Releasing](./RELEASING.md) — the release process, annotated tags, draft releases and OTA rules. Written in Russian.
- [Release qualification](./docs/RELEASE_QUALIFICATION.md) — the manual pass on real Windows before the Early access label is dropped. Written in Russian.

Engineering notes:

- [Safe module extraction plan](./docs/MODULE_EXTRACTION_PLAN.md) — staged split of `main.js`, `singbox.js` and `dpi.rs`.
- [Encrypted profile-store migration](./docs/PROFILE_STORE_MIGRATION.md) — how `profile-store.v1` works and how WebView keys are retired.
- [Hardening notes](./docs/hardening-notes.md) — sensitive-storage checklist for follow-up changes.
- [DPI channel key rotation](./docs/DPI_CHANNEL_KEY_ROTATION.md) — how the `dpi-channel-v2` minisign key is rotated. Written in Russian.

## Security and privacy notes

Ninety is open source, but the components it controls can change system-wide networking settings.

- Imported profiles and subscription URLs may contain credentials.
- Remove secrets from logs and screenshots before posting them publicly.
- Installed Windows builds store live profiles/subscriptions, WARP keys and recovery snapshots in versioned Rust/DPAPI envelopes; legacy WebView keys are removed after a successful migration. Full Portable saves this data in `NinetyData` as plain text by default. An optional password in Settings → General encrypts it with Argon2id + XChaCha20-Poly1305; the password is kept only in memory and asked for on every launch. Removing the password decrypts the files back to plain text.
- TUN mode, DPI tools and the kill switch modify Windows networking. Check the selected settings before enabling them.
- Ninety does not guarantee anonymity.

See [Privacy](./docs/privacy.md) for details on local data handling. Vulnerabilities should be reported according to [SECURITY.md](./SECURITY.md).

## Architecture

Ninety uses a Tauri WebView frontend connected to a Rust backend through Tauri commands and events.

The backend controls sing-box, helper sidecars, WARP/WireGuard state, Windows proxy and TUN settings, the kill switch, updater, logs and runtime cleanup.

The full breakdown is available in [Architecture](./docs/architecture.md).

## Build from source

Requirements:

- Rust stable.
- Node.js 20.19 or newer. Node.js 22 LTS is recommended.
- MSVC build tools.
- A Windows environment for complete Tauri builds.

```powershell
npm run preflight
npm install
npm run tauri dev
npm run tauri build
```

CI builds `sing-box` and `xray-core` from source at a pinned tag and commit, and downloads NaiveProxy, TrustTunnel and `wintun.dll` at a pinned version and SHA-256. The setup is defined in [`.github/workflows/build.yml`](./.github/workflows/build.yml).

For day-to-day development checks:

```powershell
npm run lint
npm test
```

Full Rust and Tauri checks are best left to the Windows CI pipeline unless your local Windows environment already has the required toolchain and dependencies.

## Repository map

```text
src/                  Frontend: screens, styles, i18n, config builder
src-tauri/src/        Rust backend commands and Windows integration
src-tauri/dpi/        DPI strategies, lists and bundled runtime resources
src-tauri/licenses/   Third-party notices and full license texts
docs/                 Documentation, screenshots and project images
site/                 GitHub Pages website
tests/                JavaScript unit tests
.github/workflows/    Build, checks and release automation
```

## Contributing

Bug reports, reproducible test cases, documentation fixes and focused pull requests are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a PR.

Never include private subscription URLs, access tokens, UUIDs, private keys or complete exported configs in a public connection bug report.

## Support the project

The easiest way to help is a ⭐ on GitHub: it helps other people find Ninety.

Ninety is built and maintained in spare time. If it saves you some hassle and you would like to support further development:

**TON**

```text
UQC21op6_5Qgsw0i7TQvh12XBex9I5bqmPeMNuJ20INdjtg7
```

**USDT · TRC20**

```text
TGbdvr1gSYgQciFNRjwdmAmCbNLjK9wgJR
```

Thank you 🖤

## License

[MIT](./LICENSE)

Ninety bundles third-party engines and drivers that keep their own licenses:
sing-box (GPL-3.0-or-later), Xray-core (MPL-2.0), NaiveProxy (BSD-3-Clause),
TrustTunnel Client (Apache-2.0), Wintun (WireGuard LLC prebuilt binaries
license), zapret2/winws2 (MIT), WinDivert (LGPL-3.0 or GPL-2.0) and the Cygwin
runtime (LGPL-3.0). Each one runs as a separate process, so Ninety's own code
stays MIT.

Versions, sources, modifications and full license texts:
[`src-tauri/licenses/THIRD-PARTY-NOTICES.md`](./src-tauri/licenses/THIRD-PARTY-NOTICES.md).
The same files are installed to the `licenses` folder next to `Ninety.exe`.

#!/usr/bin/env python3
"""Compile the shipped Windows installer script without building the app.

`tauri build` renders `src-tauri/windows/installer.nsi` and hands it to makensis
on a Windows runner, so a broken shell — a syntax error, a page callback that
NSIS strips as unreachable, a macro that stops expanding — is only discovered
when a release is already being cut. This renders the same template with a
representative bundle context and compiles it with makensis, which also runs on
Linux, so every push can prove the installer still builds.

Two failure classes are gated:

* any makensis error;
* any `6010 … zeroing code out` warning that is not in EXPECTED_DEAD_CODE for
  that particular script (the standalone shells share the same UI include, so
  each has its own expected set).
  NSIS fills a stripped function with zero bytes, and zero is the opcode for
  "invalid opcode": if anything still reaches that address at runtime the user
  gets an endless stream of "Distribution corrupted" boxes instead of a setup.

Usage: python3 scripts/nsis_compile_check.py [--keep]
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = ROOT / "src-tauri/windows"
KUROGANE = WINDOWS / "kurogane"



def installed_tauri_cli_tag() -> str:
    """Tag of the CLI release the build actually uses.

    The template is a pinned copy of the stock one from that release, so its
    include files and plugin have to come from the same tag. A hardcoded tag
    let a CLI bump pass here while the release runner, which bundles with the
    new include files, failed on the template.
    """
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    version = lock["packages"]["node_modules/@tauri-apps/cli"]["version"]
    return f"tauri-cli-v{version}"


TAURI_CLI_TAG = installed_tauri_cli_tag()
TAURI_NSIS_RAW = (
    "https://raw.githubusercontent.com/tauri-apps/tauri/"
    f"{TAURI_CLI_TAG}/crates/tauri-bundler/src/bundle/windows/nsis"
)
# The bundler copies everything under `includes/` next to the rendered
# installer.nsi, keeping subdirectories. Only the files the template includes
# are fetched: one it does not use may be renamed or dropped by a later CLI
# without affecting the installer.
TAURI_INCLUDES = [
    "FileAssociation.nsh",
    "console.nsh",
    "context.nsh",
    "dpi.nsh",
    "process.nsh",
    "shell.nsh",
    "shortcuts.nsh",
]
# Plugin target the bundler uses unless `installerTarget` says otherwise.
INSTALLER_TARGET = "x86-unicode"

LANGUAGES = ["English", "Russian"]

# Install and uninstall keep their own copy of the chrome helpers, and each side
# only ever calls its own variants. Nothing may be added here without proving
# the function is unreachable at runtime.
#
# Per script, because the standalone shells include the same `kurogane-ui.nsh`
# but drive only a few of its pages: what is legitimately unused in the language
# selector would be a real defect in the production installer.
EXPECTED_DEAD_CODE = {
    "installer.nsi": {
        "un.KuroganeApplyChromeInstall",
        "KuroganeApplyChromeRemove",
        "Skip",
    },
    # Pre-init locale picker: one custom page, no install/uninstall lifecycle.
    "language-selector.nsi": {
        "KuroganeApplyChromeFinish",
        "KuroganeApplyChromeInstall",
        "KuroganeApplyChromeRemove",
        "KuroganeDirectoryLeave",
        "KuroganeFinishProgress",
        "KuroganeInstFilesLeave",
        "KuroganeInstFilesShow",
        "KuroganeLicenseLeave",
        "KuroganeSignalPrimaryClick",
        "KuroganeSignalSecondaryClick",
    },
    # Visual smoke shell: install + uninstall, but no Remove-chrome page.
    "smoke.nsi": {
        "KuroganeApplyChromeRemove",
        "KuroganeFinishProgress",
        "un.KuroganeApplyChromeInstall",
        "un.KuroganeFinishProgress",
        "un.MultiUser.InstallMode.CurrentUser",
    },
    # Design gallery: zero-side-effect pages only.
    "concept-gallery.nsi": {
        "KuroganeApplyChromeFinish",
        "KuroganeApplyChromeInstall",
        "KuroganeApplyChromeRemove",
        "KuroganeDirectoryLeave",
        "KuroganeFinishProgress",
        "KuroganeInstFilesLeave",
        "KuroganeInstFilesShow",
        "KuroganeLicenseLeave",
        "KuroganeSignalPrimaryClick",
        "KuroganeSignalSecondaryClick",
    },
}

CONTEXT = {
    "installer_target": INSTALLER_TARGET,
    "unicode": "true",
    "compression": "lzma",
    "signed_plugins_path": "",
    "manufacturer": "190x4",
    "product_name": "Ninety",
    "version": "0.0.0",
    "version_with_build": "0.0.0.0",
    "homepage": "https://190x4.pw",
    "install_mode": "both",
    "license": "LICENSE.rtf",
    "installer_icon": "icon.ico",
    "sidebar_image": "",
    "header_image": "",
    "uninstaller_icon": "icon.ico",
    "uninstaller_header_image": "",
    # Without the extension, as the bundler passes it: the template appends
    # ".exe" itself. With it the preview uninstaller looked for
    # "Ninety.exe.exe" and left the application file behind.
    "main_binary_name": "Ninety",
    "main_binary_path": "Ninety.exe",
    "bundle_id": "pw.x190x4.ninety",
    "copyright": "190x4",
    "out_file": "Ninety-preview-setup.exe",
    "arch": "x64",
    "allow_downgrades": "false",
    "display_language_selector": "true",
    "install_webview2_mode": "downloadBootstrapper",
    "webview2_installer_args": "",
    "webview2_bootstrapper_path": "MicrosoftEdgeWebview2Setup.exe",
    "webview2_installer_path": "",
    "minimum_webview2_version": "",
    "uninstaller_sign_cmd": "",
    "estimated_size": "180000",
    "start_menu_folder": "Ninety",
    "installer_hooks": "installer-entry.nsh",
    "languages": LANGUAGES,
    "language_files": [f"languages/{name}.nsh" for name in LANGUAGES],
    # The payload loops only wrap File instructions; an empty payload still
    # compiles every branch that owns installer behaviour.
    "resources_dirs": [],
    "resources": [],
    "binaries": [],
    "resources_ancestors": [],
    "file_associations": [],
    "deep_link_protocols": [],
}

BLOCK = re.compile(r"\{\{#(each|if) ([\w.]+)(?: as \|(\w+)\|)?\s*~?\}\}")
CLOSE = re.compile(r"\{\{/(each|if)\}\}")
ELSE = re.compile(r"\{\{else\}\}")


def render(template: str, context: dict) -> str:
    """Expand the handlebars subset the bundler actually uses in this template."""
    out: list[str] = []
    position = 0
    while position < len(template):
        opening = BLOCK.search(template, position)
        if not opening:
            out.append(template[position:])
            break
        out.append(template[position : opening.start()])
        depth = 1
        cursor = opening.end()
        else_at: re.Match | None = None
        while depth:
            nxt_open = BLOCK.search(template, cursor)
            nxt_close = CLOSE.search(template, cursor)
            nxt_else = ELSE.search(template, cursor)
            if not nxt_close:
                raise SystemExit(f"unbalanced {{{{#{opening.group(1)}}}}} in template")
            # An `{{else}}` belongs to this block only outside nested blocks.
            if (
                depth == 1
                and else_at is None
                and nxt_else
                and nxt_else.start() < nxt_close.start()
                and (not nxt_open or nxt_else.start() < nxt_open.start())
            ):
                else_at = nxt_else
                cursor = nxt_else.end()
                continue
            if nxt_open and nxt_open.start() < nxt_close.start():
                depth += 1
                cursor = nxt_open.end()
                continue
            depth -= 1
            cursor = nxt_close.end()
            body_end = nxt_close.start()
        if else_at:
            body = template[opening.end() : else_at.start()]
            inverse = template[else_at.end() : body_end]
        else:
            body = template[opening.end() : body_end]
            inverse = ""
        kind, name, alias = opening.group(1), opening.group(2), opening.group(3)
        value = context.get(name)
        if kind == "if":
            out.append(render(body if value else inverse, context))
        elif not value:
            out.append(render(inverse, context))
        else:
            for item in value or []:
                scope = dict(context)
                scope["this"] = item
                if alias:
                    scope[alias] = item
                out.append(render(body, scope))
        position = cursor

    rendered = "".join(out)
    for key, value in context.items():
        if isinstance(value, (str, int)):
            rendered = rendered.replace(f"{{{{{key}}}}}", str(value))
    return rendered


def download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def fetch(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(download(url))


# `NsisPlugin { … url: "…", sha256: "…", … }` in the bundler's nsis/mod.rs.
PLUGIN_SOURCE = re.compile(
    r'url:\s*"(?P<url>https://[^"]+/nsis_tauri_utils\.zip)",\s*'
    r'sha256:\s*"(?P<sha256>[0-9A-Fa-f]{64})"'
)


def fetch_nsis_tauri_utils(plugins: Path) -> None:
    """Install the nsis_tauri_utils plugin the bundler of TAURI_CLI_TAG uses.

    The bundler pins the plugin release and its checksum in its own source, so
    both are read from the same tag as the include files: makensis rejects a
    call to a function the plugin does not export, which only proves something
    when it is the plugin the release build will use.
    """
    source = download(f"{TAURI_NSIS_RAW}/mod.rs").decode("utf-8")
    match = PLUGIN_SOURCE.search(source)
    if not match:
        raise SystemExit(f"nsis_tauri_utils download not found in the {TAURI_CLI_TAG} bundler")
    archive = download(match["url"])
    if hashlib.sha256(archive).hexdigest().upper() != match["sha256"].upper():
        raise SystemExit(f"nsis_tauri_utils checksum mismatch for {match['url']}")
    member = f"Plugins/{INSTALLER_TARGET}/nsis_tauri_utils.dll"
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        (plugins / "nsis_tauri_utils.dll").write_bytes(bundle.read(member))


def stage(work: Path) -> Path:
    """Lay out the directory the bundler would hand to makensis.

    The standalone Kurogane scripts resolve `..\\..\\icons\\icon.ico`, so the
    staged tree mirrors the repository layout instead of flattening it.
    """
    base = work / "src-tauri"
    windows = base / "windows"
    windows.mkdir(parents=True)
    (base / "icons").mkdir()
    shutil.copy(ROOT / "src-tauri/icons/icon.ico", base / "icons/icon.ico")

    plugins = work / "plugins"
    plugins.mkdir()
    fetch_nsis_tauri_utils(plugins)
    for name in TAURI_INCLUDES:
        fetch(f"{TAURI_NSIS_RAW}/includes/{name}", windows / name)
    for name in LANGUAGES:
        fetch(f"{TAURI_NSIS_RAW}/languages/{name}.nsh", windows / "languages" / f"{name}.nsh")

    shutil.copy(WINDOWS / "installer-entry.nsh", windows)
    shutil.copy(WINDOWS / "hooks.nsh", windows)
    shutil.copytree(KUROGANE, windows / "kurogane")
    (windows / "LICENSE.rtf").write_text("{\\rtf1 preview}", encoding="ascii")
    (windows / "Ninety.exe").write_bytes(b"preview payload")

    context = dict(
        CONTEXT,
        additional_plugins_paths=[str(plugins)],
        tauri_dir=str(base),
        installer_icon=str(base / "icons/icon.ico"),
        uninstaller_icon=str(base / "icons/icon.ico"),
        license=str(windows / "LICENSE.rtf"),
        main_binary_path=str(windows / "Ninety.exe"),
    )
    script = windows / "installer.nsi"
    template = (WINDOWS / "installer.nsi").read_text(encoding="utf-8")
    rendered = render(template, context)
    leftovers = sorted(set(re.findall(r"\{\{[^}]*\}\}", rendered)))
    if leftovers:
        raise SystemExit(f"template placeholders left unrendered: {leftovers}")
    script.write_text(rendered, encoding="utf-8")
    return script


def compile_script(script: Path, defines: list[str] | None = None) -> str:
    command = ["makensis", "-V3", "-NOCD", *(defines or []), str(script)]
    result = subprocess.run(command, capture_output=True, text=True, cwd=script.parent)
    output = result.stdout + result.stderr
    if result.returncode != 0:
        print(output)
        raise SystemExit(f"makensis failed for {script.name}")
    return output


def report_dead_code(output: str, label: str) -> list[str]:
    zeroed = set(re.findall(r'6010: \w+ function "([^"]+)" not referenced', output))
    unexpected = sorted(zeroed - EXPECTED_DEAD_CODE.get(label, set()))
    print(f"{label}: compiled, {len(zeroed)} stripped function(s)")
    return [f"{label}: {name}" for name in unexpected]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", action="store_true", help="keep the staged directory")
    args = parser.parse_args()

    if not shutil.which("makensis"):
        raise SystemExit("makensis not found")

    work = Path(tempfile.mkdtemp(prefix="ninety-nsis-"))
    try:
        script = stage(work)

        # The standalone shells share kurogane-ui.nsh with the installer, and the
        # selector has to be compiled first: the installer embeds the resulting
        # kurogane-language.exe, exactly as the release workflow does.
        # Their findings count too: kurogane-language.exe ships inside the
        # installer, so a zero-filled function there reaches the user the same
        # way. Previously only installer.nsi was gated.
        unexpected: list[str] = []
        for name in ("language-selector.nsi", "smoke.nsi", "concept-gallery.nsi"):
            output = compile_script(script.parent / "kurogane" / name, ["-DVERSION=0.0.0"])
            unexpected += report_dead_code(output, name)

        unexpected += report_dead_code(compile_script(script), "installer.nsi")

        if unexpected:
            print(
                "NSIS stripped code that is not known to be dead: "
                + ", ".join(unexpected)
            )
            print(
                "A stripped function is zero-filled, and reaching one at runtime "
                'shows "Distribution corrupted: invalid opcode" on every event.'
            )
            return 1
    finally:
        if args.keep:
            print(f"staged in {work}")
        else:
            shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

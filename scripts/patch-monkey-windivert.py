#!/usr/bin/env python3
"""Build the "Monkey" WinDivert.dll used by src-tauri/dpi/bin-monkey.

The stealth driver mode loads the same Microsoft-signed WinDivert64.sys under a
different service and file name. Both names are wide (UTF-16LE) strings inside
WinDivert.dll, so the DLL is patched in place:

  service name        WinDivert                    -> Monkey
  driver file         \\WinDivert64.sys            -> \\Monkey64.sys
  install mutex       WinDivertDriverInstallMutex  -> MonkeyDriverInstallMutex

The device name \\\\.\\WinDivert is created by the driver itself in DriverEntry,
so it must stay as is: the service-name replacement skips every occurrence that
directly follows a backslash. Replacements are padded with NUL characters, the
file keeps its length and every other byte.

Usage:
  python3 scripts/patch-monkey-windivert.py <WinDivert.dll> <out WinDivert.dll>
"""
import sys
from pathlib import Path


def wide(text):
    return text.encode("utf-16-le")


def replace_padded(data, old, new, *, skip_after_backslash=False):
    """Replace every whole wide string `old` with `new` padded to the same size."""
    old_b, new_b = wide(old), wide(new)
    if len(new_b) > len(old_b):
        raise SystemExit(f"replacement {new!r} is longer than {old!r}")
    padded = new_b + b"\0" * (len(old_b) - len(new_b))
    out = bytearray(data)
    count = 0
    start = 0
    while True:
        index = out.find(old_b, start)
        if index < 0:
            break
        start = index + len(old_b)
        if skip_after_backslash and index >= 2 and out[index - 2:index] == wide("\\"):
            continue
        out[index:index + len(old_b)] = padded
        count += 1
    return bytes(out), count


def patch(data):
    # Longest strings first: the bare service name is a prefix of the other two.
    data, mutex = replace_padded(data, "WinDivertDriverInstallMutex", "MonkeyDriverInstallMutex")
    data, sysfile = replace_padded(data, "\\WinDivert64.sys", "\\Monkey64.sys")
    data, service = replace_padded(data, "WinDivert", "Monkey", skip_after_backslash=True)
    if not (mutex and sysfile and service):
        raise SystemExit(
            f"unexpected WinDivert.dll layout: mutex={mutex} sys={sysfile} service={service}"
        )
    if wide("\\\\.\\WinDivert") not in data:
        raise SystemExit("device name \\\\.\\WinDivert disappeared; refusing to write")
    return data


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    source, target = Path(sys.argv[1]), Path(sys.argv[2])
    data = source.read_bytes()
    patched = patch(data)
    if len(patched) != len(data):
        raise SystemExit("patched DLL changed its size")
    target.write_bytes(patched)
    print(f"OK: {target} ({len(patched)} bytes)")


if __name__ == "__main__":
    main()

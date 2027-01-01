# Ninety on WinGet

The VPS checks the 20 most recent successful `build.yml` push runs every five
minutes, starting with version 0.29.4. A release must have a stable `vX.Y.Z`
tag, a matching commit, successful provenance and OTA checks, and a published
GitHub release. The timer skips versions already in
[WinGet](https://github.com/microsoft/winget-pkgs/tree/master/manifests/1/190x4/Ninety)
and checks for existing pull requests. A closed submission on the same branch
requires manual review. Microsoft handles validation and publication.

`submit.py` downloads the public x64 NSIS installer without running it, checks
its SHA-256 against GitHub's digest, and updates the four accepted 0.19.0
templates, including both locales. It validates the result against Microsoft's
1.28.0 JSON schemas. Each version gets a branch in the owner's fork based on
upstream `master`. A retry can reuse a branch only if all four files match.
The installer type, package metadata and schema version come from the installed
templates. Review them when any of these change.

## Operation

The service uses the existing GitHub CLI login with read-only access to the
CLI configuration. It runs from a separate installation so editing a checkout
cannot change what runs unattended. No submission credentials are stored in CI.

```sh
systemctl list-timers ninety-winget.timer
journalctl -u ninety-winget.service -n 15 --no-pager
python3 -I -B /usr/local/lib/ninety-winget/submit.py --version 0.29.4
```

By default the command is read-only. Add `--submit` to submit a missing
version. An explicit `--version X.Y.Z` looks up the run by tag commit, even
outside the polling window. Check the PR in `microsoft/winget-pkgs` for the
validation and publishing results. To pause submissions, run
`systemctl disable --now ninety-winget.timer`.

## Installation

Requires Linux with systemd, Python 3.11+, PyYAML, jsonschema, curl and
`gh` authenticated as the repository owner with access to the existing
`winget-pkgs` fork. Run the tests from the project root. For upgrades, stop
the timer and back up the installed files before applying the reviewed copy.

```sh
python3 -I -B -m unittest discover -s tests -p test_winget.py
cd packaging/winget
dest=/usr/local/lib/ninety-winget
templates=manifests/1/190x4/Ninety/0.19.0
install -d -m 0755 "$dest/$templates"
install -m 0644 submit.py "$dest/"
install -m 0644 "$templates"/*.yaml "$dest/$templates/"
systemd-analyze verify "$PWD/ninety-winget.service" "$PWD/ninety-winget.timer"
install -m 0644 ninety-winget.service ninety-winget.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ninety-winget.timer
```

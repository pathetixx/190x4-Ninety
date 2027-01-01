"""Publish verified Ninety releases to WinGet through the local GitHub CLI."""

import argparse
import base64
import hashlib
import json
import re
import subprocess
from datetime import date
from pathlib import Path
from urllib.parse import quote


OWNER = "pathetixx"
APP = f"repos/{OWNER}/190x4-Ninety"
RELEASES = f"https://github.com/{OWNER}/190x4-Ninety/releases"
UPSTREAM = "repos/microsoft/winget-pkgs"
FORK = f"repos/{OWNER}/winget-pkgs"
PACKAGE = "190x4.Ninety"
ROOT = "manifests/1/190x4/Ninety"
TEMPLATES = Path(__file__).resolve().parent / ROOT / "0.19.0"
SCHEMAS = "3cd30920bb9b603bf350f92ec8578a9be9d68543"  # microsoft/winget-cli
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
FIRST = (0, 29, 4)


def api(path, body=None):
    args = ["gh", "api", "--hostname", "github.com", path]
    if body is not None:
        args.extend(["--method", "POST", "--input", "-"])
    result = subprocess.run(args, input=json.dumps(body) if body is not None else "",
                            capture_output=True, text=True, timeout=40)
    if result.returncode:
        # Do not log response bodies, redirect URLs or credential diagnostics.
        status = re.search(r"HTTP [0-9]{3}", result.stderr)
        raise RuntimeError(f"GitHub API {path} failed ({status[0] if status else result.returncode})")
    return json.loads(result.stdout)


def stable_build(run):
    tag = run["head_branch"] or ""
    return (tag.startswith("v") and VERSION.fullmatch(tag[1:]) is not None
            and run["event"] == "push" and run["conclusion"] == "success"
            and run["path"] == ".github/workflows/build.yml"
            and (run["head_repository"] or {}).get("full_name") == "pathetixx/190x4-Ninety"
            and (run["actor"] or {}).get("login") == OWNER)


def verified_release(run):
    tag = run["head_branch"]
    sha = run["head_sha"]
    if api(f"{APP}/commits/refs/tags/{tag}")["sha"] != sha:
        raise ValueError(f"{tag} no longer points to {sha}")
    # A successful retry can reuse the provenance check from an earlier attempt.
    jobs = api(f"{APP}/actions/runs/{run['id']}/jobs?filter=all&per_page=100")["jobs"]

    def completed(job_name, step_name):
        successes = [j["completed_at"] for j in jobs
                     if j["name"] == job_name and j["head_sha"] == sha and j["conclusion"] == "success"
                     and any(s["name"] == step_name and s["conclusion"] == "success" for s in j["steps"])]
        if not successes:
            raise ValueError(f"{tag} missing successful {step_name}")
        return max(successes)

    completed("build-windows", "Check release provenance")
    verified_at = completed("release-on-tag", "Verify published GitHub and GitLab OTA")
    release = api(f"{APP}/releases/tags/{tag}")
    if release["tag_name"] != tag or release["draft"] or release["prerelease"] or not release["published_at"]:
        raise ValueError(f"{tag} is not a published stable release")
    if not run["created_at"] <= release["published_at"] <= verified_at:
        raise ValueError(f"{tag} published outside the verified build")
    if any(a["updated_at"] > verified_at for a in release["assets"] if a["name"].endswith("-setup.exe")):
        raise ValueError(f"{tag} installer changed after verification")
    return release


def installer(release):
    tag = release["tag_name"]
    name = f"Ninety_{tag[1:]}_x64-setup.exe"
    url = f"{RELEASES}/download/{tag}/{name}"
    asset, = [a for a in release["assets"] if a["name"] == name]
    if (asset["state"] != "uploaded" or asset["browser_download_url"] != url
            or not re.fullmatch("sha256:[a-f0-9]{64}", asset["digest"] or "")
            or not 0 < asset["size"] <= 256 * 1024 * 1024):
        raise ValueError(f"Unexpected installer metadata for {tag}")
    with subprocess.Popen(["curl", "-q", "--fail", "--silent", "--location", "--proto", "=https",
                           "--max-time", "120", "--max-filesize", str(asset["size"]), url],
                          stdout=subprocess.PIPE) as download:
        digest = hashlib.file_digest(download.stdout, "sha256").hexdigest()
    if download.returncode or f"sha256:{digest}" != asset["digest"]:
        raise ValueError(f"Failed to verify {name}")
    return url, digest.upper()


def manifests(version, published, url, digest):
    updates = {
        "PackageVersion": version,
        "ReleaseDate": published,
        "ReleaseNotesUrl": f"{RELEASES}/tag/v{version}",
        "InstallerUrl": url,
        "InstallerSha256": digest,
    }
    files = {}
    for suffix in ("", ".installer", ".locale.en-US", ".locale.ru-RU"):
        name = f"{PACKAGE}{suffix}.yaml"
        text = (TEMPLATES / name).read_text(encoding="utf-8")
        keys = ["PackageVersion"]
        if suffix == ".installer":
            keys.extend(["ReleaseDate", "InstallerUrl", "InstallerSha256"])
        elif suffix:
            keys.append("ReleaseNotesUrl")
        for key in keys:
            text, count = re.subn(rf"^( *{key}: ).+$", rf"\g<1>{updates[key]}", text, flags=re.M)
            if count != 1:
                raise ValueError(f"Expected one {key} in {name}")
        files[f"{ROOT}/{version}/{name}"] = text
    return files


def validate(files):
    import jsonschema
    import yaml

    for text in files.values():
        doc = yaml.safe_load(text)
        if "ReleaseDate" in doc:
            doc["ReleaseDate"] = doc["ReleaseDate"].isoformat()
        name = f"manifest.{doc['ManifestType']}.1.28.0.json"
        blob = api(f"repos/microsoft/winget-cli/contents/schemas/JSON/manifests/v1.28.0/{name}?ref={SCHEMAS}")
        schema = json.loads(base64.b64decode(blob["content"]))
        jsonschema.Draft7Validator(schema).validate(doc)


def existing_pr(version, branch):
    # A closed submission must never be resubmitted by the timer.
    own = api(f"{UPSTREAM}/pulls?state=all&head={OWNER}:{branch}")
    if own:
        return own[0]["number"]
    query = quote(f'repo:microsoft/winget-pkgs is:pr is:open "{PACKAGE}" in:title,body')
    search = api(f"search/issues?q={query}&per_page=100")
    if search["incomplete_results"] or search["total_count"] > len(search["items"]):
        raise RuntimeError("Incomplete search for duplicate submissions")
    for pr in search["items"]:
        files = api(f"{UPSTREAM}/pulls/{pr['number']}/files")
        if any(f["filename"].startswith(f"{ROOT}/{version}/") for f in files):
            return pr["number"]
    return None


def prepare_branch(branch, files, title):
    # A failed PR request can leave a completed branch. Never overwrite it.
    ref = f"refs/heads/{branch}"
    refs = api(f"{FORK}/git/matching-refs/heads/{branch}")
    if not any(r["ref"] == ref for r in refs):
        base = api(f"{UPSTREAM}/git/ref/heads/master")["object"]["sha"]
        tree = api(f"{FORK}/git/commits/{base}")["tree"]["sha"]
        entries = [dict(path=path, mode="100644", type="blob", content=text)
                   for path, text in files.items()]
        new_tree = api(f"{FORK}/git/trees", dict(base_tree=tree, tree=entries))
        commit = api(f"{FORK}/git/commits", dict(message=title, tree=new_tree["sha"], parents=[base]))
        api(f"{FORK}/git/refs", dict(ref=ref, sha=commit["sha"]))
    diff = api(f"{UPSTREAM}/compare/master...{OWNER}:{branch}")
    if diff["ahead_by"] != 1 or len(diff["files"]) != len(files):
        raise ValueError(f"Unexpected diff for {branch}")
    for item in diff["files"]:
        if item["status"] != "added" or item["filename"] not in files:
            raise ValueError(f"Unexpected change on {branch}")
        blob = api(f"{FORK}/git/blobs/{item['sha']}")
        if base64.b64decode(blob["content"]) != files[item["filename"]].encode():
            raise ValueError(f"Unexpected manifest on {branch}")
    return diff["commits"][0]["sha"]


def submit(run, write):
    version = run["head_branch"][1:]
    branch = f"{PACKAGE}-{version}"
    number = existing_pr(version, branch)
    if number:
        print(f"{version} already submitted in #{number}")
        return
    release = verified_release(run)
    url, digest = installer(release)
    published = date.fromisoformat(release["published_at"][:10]).isoformat()
    files = manifests(version, published, url, digest)
    validate(files)
    print(f"Validated {version} from run {run['id']} at {run['head_sha']}, SHA256 {digest}")
    if not write:
        return
    title = f"Update: {PACKAGE} to {version}"
    sha = prepare_branch(branch, files, title)
    if existing_pr(version, branch) or version in published_versions():
        return
    body = f"""## 📖 Description
Update {PACKAGE} to [{version}]({RELEASES}/tag/v{version}) using the x64 NSIS installer.
Verified the downloaded installer against the GitHub release SHA-256 digest and checked all four YAML files against Microsoft's 1.28.0 JSON schemas. WinGet CLI validation and installation were unavailable on Linux.

## ✅ Checklist
- [x] Signed the [Contributor License Agreement](https://cla.opensource.microsoft.com)
- [ ] Linked to an issue (not applicable)

## 📦 Manifest Checklist
- [x] Checked for duplicate open pull requests
- [x] This PR only modifies one package version
- [ ] Validated locally with `winget validate --manifest <path>`
- [ ] Tested locally with `winget install --manifest <path>`
- [x] Manifest conforms to the [1.28 schema](https://github.com/microsoft/winget-pkgs/tree/master/doc/manifest/schema/1.28.0)
"""
    pr = api(f"{UPSTREAM}/pulls", dict(head=f"{OWNER}:{branch}", base="master", title=title, body=body))
    print(f"Submitted https://github.com/microsoft/winget-pkgs/pull/{pr['number']} at {sha}")
    if pr["head"]["sha"] != sha or pr["user"]["login"] != OWNER:
        raise ValueError("Check PR author and head commit")


def published_versions():
    return {entry["name"] for entry in api(f"{UPSTREAM}/contents/{ROOT}")}


def process(target, write):
    if api("user")["login"] != OWNER:
        raise RuntimeError("Unexpected GitHub account")
    query = "event=push&status=success&per_page=20"
    if target:
        if not VERSION.fullmatch(target):
            raise ValueError("Expected X.Y.Z")
        query += "&head_sha=" + api(f"{APP}/commits/refs/tags/v{target}")["sha"]
    runs = api(f"{APP}/actions/workflows/build.yml/runs?{query}")
    candidates = {}
    for run in runs["workflow_runs"]:
        if stable_build(run):
            version = run["head_branch"][1:]
            if tuple(map(int, version.split("."))) >= FIRST:
                candidates.setdefault(version, run)
    if target and target not in candidates:
        raise ValueError("No matching successful stable build")
    published = published_versions()
    errors = []
    for version, run in reversed(candidates.items()):
        if version in published or (target and version != target):
            continue
        # A broken or withdrawn older release must not block later updates.
        try:
            submit(run, write)
        except Exception as error:
            errors.append(error)
    if errors:
        raise ExceptionGroup("WinGet submission failed", errors)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--submit", action="store_true", help="Create missing branches and pull requests")
    parser.add_argument("--version", help="Limit processing to one stable version")
    args = parser.parse_args()
    process(args.version, args.submit)

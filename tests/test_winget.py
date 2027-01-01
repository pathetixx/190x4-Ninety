import base64
import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch


path = Path(__file__).parents[1] / "packaging" / "winget" / "submit.py"
spec = importlib.util.spec_from_file_location("winget", path)
winget = importlib.util.module_from_spec(spec)
spec.loader.exec_module(winget)

SHA = "a" * 40
RUN = dict(id=42, head_branch="v0.29.4", head_sha=SHA, event="push", conclusion="success",
           path=".github/workflows/build.yml", head_repository={"full_name": "pathetixx/190x4-Ninety"},
           actor={"login": "pathetixx"}, created_at="2026-12-31T10:08:01Z")
RELEASE = dict(tag_name="v0.29.4", draft=False, prerelease=False, published_at="2026-12-31T10:29:48Z",
               assets=[dict(name="Ninety_0.29.4_x64-setup.exe", updated_at="2026-12-31T10:29:35Z")])
JOBS = [dict(name=name, head_sha=SHA, conclusion="success", completed_at="2026-12-31T10:29:53Z",
             steps=[dict(name=step, conclusion="success")])
        for name, step in [("build-windows", "Check release provenance"),
                           ("release-on-tag", "Verify published GitHub and GitLab OTA")]]


class WinGetTests(unittest.TestCase):
    def setUp(self):
        # Keep simulated PR links out of CI logs.
        self.enterContext(patch.object(winget, "print", create=True))

    def test_only_successful_stable_tag_pushes_by_the_owner(self):
        self.assertTrue(winget.stable_build(RUN))
        for change in (dict(head_branch="dpi-channel-v2"), dict(head_branch="v0.29.4-rc1"),
                       dict(head_branch="main"), dict(event="workflow_dispatch"), dict(event="pull_request"),
                       dict(conclusion="failure"), dict(path=".github/workflows/checks.yml"),
                       dict(head_repository={"full_name": "fork/Ninety"}), dict(actor={"login": "other"})):
            with self.subTest(change=change):
                self.assertFalse(winget.stable_build({**RUN, **change}))

    def test_release_must_match_the_successful_run(self):
        with patch.object(winget, "api", side_effect=[{"sha": SHA}, {"jobs": JOBS}, RELEASE]):
            self.assertEqual(winget.verified_release(RUN), RELEASE)
        for sha, jobs, change in (
            ("b" * 40, JOBS, {}), (SHA, JOBS[:1], {}), (SHA, JOBS[1:], {}),
            (SHA, [JOBS[0], dict(JOBS[1], head_sha="b" * 40)], {}),
            (SHA, [JOBS[0], dict(JOBS[1], steps=[])], {}),
            (SHA, JOBS, dict(draft=True)), (SHA, JOBS, dict(prerelease=True)),
            (SHA, JOBS, dict(tag_name="v0.29.5")), (SHA, JOBS, dict(published_at="2027-01-01T10:00:00Z")),
            (SHA, JOBS, dict(assets=[dict(RELEASE["assets"][0], updated_at="2027-01-01T10:00:00Z")])),
        ):
            with self.subTest(sha=sha, jobs=jobs, change=change), self.assertRaises(ValueError), \
                    patch.object(winget, "api", side_effect=[{"sha": sha}, {"jobs": jobs}, {**RELEASE, **change}]):
                winget.verified_release(RUN)

    def test_installer_requires_the_exact_asset_and_digest(self):
        asset = dict(RELEASE["assets"][0], state="uploaded", size=100, digest="sha256:" + "a" * 64,
                     browser_download_url="https://example.invalid/installer")
        with patch.object(winget.subprocess, "Popen") as download:
            with self.assertRaises(ValueError):
                winget.installer(dict(RELEASE, assets=[asset]))
            asset["browser_download_url"] = f"{winget.RELEASES}/download/v0.29.4/{asset['name']}"
            with self.assertRaises(ValueError):
                winget.installer(dict(RELEASE, assets=[asset, asset]))
            download.assert_not_called()
            download.return_value.__enter__.return_value.returncode = 0
            with patch.object(winget.hashlib, "file_digest") as checksum:
                checksum.return_value.hexdigest.return_value = "b" * 64
                with self.assertRaises(ValueError):
                    winget.installer(dict(RELEASE, assets=[asset]))
                checksum.return_value.hexdigest.return_value = "a" * 64
                self.assertEqual(winget.installer(dict(RELEASE, assets=[asset])),
                                 (asset["browser_download_url"], "A" * 64))

    def test_manifests_update_both_locales_and_only_one_version(self):
        url = f"{winget.RELEASES}/download/v1.2.3/Ninety_1.2.3_x64-setup.exe"
        files = winget.manifests("1.2.3", "2026-12-31", url, "F" * 64)
        prefix = "manifests/1/190x4/Ninety/1.2.3/190x4.Ninety"
        self.assertEqual(len(files), 4)
        for text in files.values():
            self.assertIn("PackageIdentifier: 190x4.Ninety\nPackageVersion: 1.2.3\n", text)
            self.assertNotIn("0.19.0", text)
        installer = files[f"{prefix}.installer.yaml"]
        self.assertIn("ReleaseDate: 2026-12-31\n", installer)
        self.assertIn(f"InstallerUrl: {url}\n", installer)
        self.assertIn("InstallerSha256: " + "F" * 64, installer)
        for locale in ("en-US", "ru-RU"):
            self.assertIn(f"ReleaseNotesUrl: {winget.RELEASES}/tag/v1.2.3\n",
                          files[f"{prefix}.locale.{locale}.yaml"])

    def test_skip_existing_own_or_community_submissions(self):
        for replies in (
            [[dict(number=1, state="closed")]],
            [[], dict(incomplete_results=False, total_count=1, items=[dict(number=2)]),
             [dict(filename=f"{winget.ROOT}/0.29.4/190x4.Ninety.yaml")]],
        ):
            with patch.object(winget, "api", side_effect=replies) as api:
                winget.submit(RUN, True)
                self.assertTrue(all(len(call.args) == 1 for call in api.call_args_list))

    def test_existing_branch_with_unexpected_files_is_never_modified(self):
        responses = [[dict(ref="refs/heads/test")], dict(ahead_by=1, files=[dict(status="modified")])]
        with patch.object(winget, "api", side_effect=responses) as api:
            with self.assertRaises(ValueError):
                winget.prepare_branch("test", {"name.yaml": "expected"}, "Update")
        self.assertTrue(all(len(call.args) == 1 for call in api.call_args_list))

    def test_submit_builds_on_upstream_and_verifies_the_fork_before_opening_a_pr(self):
        requests = []
        blobs = {}

        def fake_api(path, body=None):
            if body is not None:
                requests.append((path, body))
            if path.endswith("/git/trees"):
                self.assertEqual(body["base_tree"], "upstream-tree")
                for entry in body["tree"]:
                    blobs[entry["path"]] = base64.b64encode(entry["content"].encode()).decode()
                return {"sha": "new-tree"}
            if "/compare/" in path:
                return dict(ahead_by=1, commits=[dict(sha=SHA)],
                            files=[dict(filename=f, sha=str(i), status="added") for i, f in enumerate(blobs)])
            if "/git/blobs/" in path:
                return {"content": list(blobs.values())[int(path.rsplit("/", 1)[1])]}
            return {
                f"{winget.FORK}/git/matching-refs/heads/190x4.Ninety-0.29.4": [],
                f"{winget.UPSTREAM}/git/ref/heads/master": dict(object=dict(sha="upstream")),
                f"{winget.FORK}/git/commits/upstream": dict(tree=dict(sha="upstream-tree")),
                f"{winget.FORK}/git/commits": dict(sha=SHA),
                f"{winget.FORK}/git/refs": {},
                f"{winget.UPSTREAM}/contents/{winget.ROOT}": [],
                f"{winget.UPSTREAM}/pulls": dict(number=123, head=dict(sha=SHA), user=dict(login=winget.OWNER)),
            }[path]

        with patch.object(winget, "api", side_effect=fake_api), \
                patch.object(winget, "existing_pr", return_value=None), \
                patch.object(winget, "verified_release", return_value=RELEASE), \
                patch.object(winget, "installer", return_value=("https://example.invalid", "F" * 64)), \
                patch.object(winget, "validate") as validate:
            winget.submit(RUN, False)
            self.assertEqual(requests, [])
            validate.assert_called_once()
            winget.submit(RUN, True)
        self.assertEqual(len(blobs), 4)
        self.assertEqual(len(requests), 4)
        self.assertEqual(requests[1][1]["parents"], ["upstream"])
        self.assertEqual(requests[2][1], dict(ref="refs/heads/190x4.Ninety-0.29.4", sha=SHA))
        self.assertEqual(requests[3][0], "repos/microsoft/winget-pkgs/pulls")
        self.assertEqual(requests[3][1]["head"], "pathetixx:190x4.Ninety-0.29.4")
        self.assertEqual(requests[3][1]["base"], "master")

    def test_poll_skips_older_and_published_versions_and_deduplicates_retries(self):
        runs = [RUN, RUN, dict(RUN, head_branch="v0.29.3"), dict(RUN, head_branch="v0.29.5")]
        replies = [dict(login="pathetixx"), dict(workflow_runs=runs), [dict(name="0.29.5")]]
        with patch.object(winget, "api", side_effect=replies), patch.object(winget, "submit") as submit:
            winget.process(None, False)
            submit.assert_called_once_with(RUN, False)

    def test_wrong_github_login_is_rejected_before_publication(self):
        with patch.object(winget, "api", return_value={"login": "other"}), self.assertRaises(RuntimeError):
            winget.process(None, True)

    def test_failed_release_does_not_block_the_next_version(self):
        newer = dict(RUN, head_branch="v0.29.5")
        replies = [dict(login="pathetixx"), dict(workflow_runs=[newer, RUN]), []]
        with patch.object(winget, "api", side_effect=replies), \
                patch.object(winget, "submit", side_effect=[ValueError(), None]) as submit:
            with self.assertRaises(ExceptionGroup):
                winget.process(None, True)
            submit.assert_called_with(newer, True)

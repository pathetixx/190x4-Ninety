import os
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
GENERATOR = ROOT / "src-tauri" / "dpi" / "gen_strategies.py"
CORE_STEMS = [
    "general",
    "general (ALT)",
    *(f"general (ALT{i})" for i in range(2, 15)),
    "general (FAKE TLS AUTO)",
    "general (FAKE TLS AUTO ALT)",
    "general (FAKE TLS AUTO ALT2)",
    "general (FAKE TLS AUTO ALT3)",
    "general (FAKE TLS AUTO ALT4)",
    "general (SIMPLE FAKE)",
    "general (SIMPLE FAKE ALT)",
    "general (SIMPLE FAKE ALT2)",
]

# A trimmed Flowseal 2.x start block: globals, Lua init, templates, profiles
# separated by blank lines inside the ^ continuation.
STRATEGY = (
    '@echo off\n'
    'set "BIN=%~dp0bin\\"\nset "LISTS=%~dp0lists\\"\nset "LUA=%~dp0lua\\"\n'
    'start "zapret: %~n0" /min "%BIN%winws2.exe" --wf-tcp-out=80,443,%GameFilterTCP% '
    '--wf-udp-out=443,%GameFilterUDP% %YoutubeWSOptions% ^\n'
    '\n'
    '--lua-init=@"%LUA%blobs.lua" ^\n'
    '--lua-init=@"%LUA%zapret-lib.lua" ^\n'
    '--lua-init=@"%LUA%zapret-antidpi.lua" ^\n'
    '\n'
    '--template=i ^\n'
    '--ipset-exclude="%LISTS%ipset-exclude.txt" --ipset-exclude="%LISTS%ipset-exclude-user.txt" ^\n'
    '--new ^\n'
    '\n'
    '%YoutubeWSProfile% ^\n'
    '--name="Domain TLS" ^\n'
    '--filter-tcp=80,443 ^\n'
    '--hostlist="%LISTS%list-general.txt" ^\n'
    '--import=i ^\n'
    '--payload=tls_client_hello,http_req ^\n'
    '--lua-desync=multisplit:pos=1:seqovl=568:seqovl_pattern=tls_4pda ^\n'
    '--new ^\n'
    '\n'
    '--name="GameFilter UDP" ^\n'
    '--filter-udp=%GameFilterUDP% ^\n'
    '--ipset="%LISTS%ipset-all.txt" ^\n'
    '--import=i ^\n'
    '--out-range=-n2 ^\n'
    '--payload=all ^\n'
    '--lua-desync=fake:blob=ACTIVE_GAME:repeats=12:payload=all\n'
    '\n'
    'echo done\n'
)

SERVICE = (
    '@echo off\n'
    ':youtube_ws_status\n'
    'set "YoutubeWSOptions="\n'
    'if not exist "%YoutubeWSFile%" set "YoutubeWSRequestedMode=ws-disorder"\n'
    'call :youtube_ws_mode disabled\n'
    'call :youtube_ws_mode ws-fake "--lua-desync=fake:blob=gz:repeats=5 --lua-desync=multidisorder:pos=1,midsld" "--blob=gz:0x00000000"\n'
    'call :youtube_ws_mode ws-disorder "--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero"\n'
    'set "YoutubeWSOptions=--wf-tcp-empty=1 --ipcache-hostname=1 --lua-init=@"..\\lua\\wssize-compensate.lua" --lua-init=@"..\\lua\\wssize-retry.lua""\n'
    'if defined YoutubeWSExtra set "YoutubeWSOptions=%YoutubeWSOptions% %YoutubeWSExtra%"\n'
    'set "YoutubeWSProfile=--name=GooglevideoWS --filter-tcp=443 --hostlist-domains=googlevideo.com '
    '--payload=all --in-range=-s1 --lua-desync=wssize_first_retry --lua-desync=wssize_compensate '
    '--in-range=x --lua-desync=wssize:wsize=1:scale=1 --payload=tls_client_hello %YoutubeWSActions% --new"\n'
)

BLOBS = (
    'local blobs = {\n'
    '\tACTIVE_GAME      = "ACTIVE_GAME_UDP.bin",\n'
    '\ttls_4pda         = "tls_clienthello_4pda_to.bin",\n'
    '\ttls_google       = "tls_clienthello_www_google_com.bin",\n'
    '}\n'
)


def write_release(directory: Path, body: str = STRATEGY) -> None:
    for stem in CORE_STEMS:
        (directory / f"{stem}.bat").write_text(body, encoding="utf-8")
    (directory / "service.bat").write_text(SERVICE, encoding="utf-8")
    (directory / "lua").mkdir()
    (directory / "lua" / "blobs.lua").write_text(BLOBS, encoding="utf-8")


def with_profile(extra: str) -> str:
    # Insert extra lines into the Domain TLS profile.
    return STRATEGY.replace('--import=i ^\n--payload=tls', f"{extra}--import=i ^\n--payload=tls", 1)


class DpiStrategyGuardTests(unittest.TestCase):
    def run_generator(self, source: Path, output: Path) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(GENERATOR), str(source), str(output)],
            capture_output=True,
            text=True,
            check=False,
            # Reproduce the Windows runner console that cannot encode the
            # generator's Russian diagnostics and previously crashed post-write.
            env={**os.environ, "PYTHONIOENCODING": "cp1252"},
        )

    def generate(self, body: str = STRATEGY):
        raw = tempfile.TemporaryDirectory()
        self.addCleanup(raw.cleanup)
        source = Path(raw.name)
        output = source / "out" / "strategies.json"
        write_release(source, body)
        return source, output, self.run_generator(source, output)

    def test_core_allowlist_generates_only_reviewed_autopick_profiles(self):
        _, output, result = self.generate()

        self.assertEqual(result.returncode, 0, result.stderr)
        strategies = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(len(strategies), len(CORE_STEMS))
        self.assertTrue(all(not item["experimental"] for item in strategies))

    def test_blank_lines_inside_the_continuation_keep_the_whole_command(self):
        _, output, result = self.generate()

        self.assertEqual(result.returncode, 0, result.stderr)
        general = json.loads(output.read_text(encoding="utf-8"))[0]
        self.assertEqual(general["id"], "general")
        args = general["args"]
        self.assertIn("--name=Domain TLS", args)
        self.assertEqual(args[-1], "--lua-desync=fake:blob=ACTIVE_GAME:repeats=12:payload=all")
        self.assertNotIn("echo", args)

    def test_blobs_lua_becomes_explicit_blobs_of_used_payloads(self):
        _, output, result = self.generate()

        self.assertEqual(result.returncode, 0, result.stderr)
        args = json.loads(output.read_text(encoding="utf-8"))[0]["args"]
        self.assertFalse(any("blobs.lua" in arg for arg in args))
        self.assertIn("--blob=tls_4pda:@%BIN%tls_clienthello_4pda_to.bin", args)
        self.assertIn("--blob=ACTIVE_GAME:@%BIN%ACTIVE_GAME_UDP.bin", args)
        # Unused table entries are not loaded.
        self.assertFalse(any(arg.startswith("--blob=tls_google:") for arg in args))
        # Blobs go where blobs.lua was, before the libraries.
        self.assertLess(
            args.index("--blob=tls_4pda:@%BIN%tls_clienthello_4pda_to.bin"),
            args.index("--lua-init=@%LUA%zapret-lib.lua"),
        )

    def test_youtube_ws_modes_come_from_service_bat(self):
        _, output, result = self.generate()

        self.assertEqual(result.returncode, 0, result.stderr)
        ws = json.loads((output.parent / "youtube-ws.json").read_text(encoding="utf-8"))
        self.assertEqual(ws["default"], "ws-disorder")
        self.assertEqual([mode["id"] for mode in ws["modes"]], ["ws-fake", "ws-disorder"])
        self.assertIn("--lua-init=@%LUA%wssize-retry.lua", ws["options"])
        self.assertEqual(ws["profile"][-1], "--new")
        self.assertEqual(ws["profile"].count("%YoutubeWSActions%"), 1)
        self.assertEqual(ws["modes"][0]["extra"], ["--blob=gz:0x00000000"])

    def test_known_inline_lua_becomes_a_hex_blob(self):
        body = STRATEGY.replace(
            '--lua-init=@"%LUA%zapret-antidpi.lua" ^\n',
            '--lua-init=@"%LUA%zapret-antidpi.lua" ^\n'
            '--lua-init="zero4=string.rep(string.char(0),4)" ^\n',
        )
        _, output, result = self.generate(body)

        self.assertEqual(result.returncode, 0, result.stderr)
        args = json.loads(output.read_text(encoding="utf-8"))[0]["args"]
        self.assertIn("--blob=zero4:0x00000000", args)
        self.assertFalse(any(arg.startswith("--lua-init=zero4") for arg in args))

    def test_other_inline_lua_is_rejected(self):
        body = STRATEGY.replace(
            '--lua-init=@"%LUA%zapret-antidpi.lua" ^\n',
            '--lua-init=@"%LUA%zapret-antidpi.lua" ^\n'
            '--lua-init="os.execute(\'calc\')" ^\n',
        )
        _, output, result = self.generate(body)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("inline Lua is not allowed", result.stderr + result.stdout)
        self.assertFalse(output.exists())

    def test_wssize_fixer_accepts_only_reviewed_options(self):
        fixer = "--lua-desync=wssize_fixer:dir=out:wsize=1:scale=1:cutoff=n3:forced_cutoff=no"
        by_payload = "--lua-desync=wssize_fixer:forced_cutoff=tls_client_hello,http_req"
        _, output, result = self.generate(with_profile(f"{fixer} ^\n{by_payload} ^\n"))
        self.assertEqual(result.returncode, 0, result.stderr)
        args = json.loads(output.read_text(encoding="utf-8"))[0]["args"]
        self.assertIn(fixer, args)
        self.assertIn(by_payload, args)

        for value in (
            "pos_parse", "wssize_fixer:fool=load", "wssize_fixer:cutoff=n1-n2",
            "wssize_fixer:forced_cutoff=bogus", "wssize_fixer:scale=15",
            "wssize_fixer:wsize=65536", "wssize_fixer:dir", "fake:cutoff=n3",
        ):
            with self.subTest(value=value):
                _, output, result = self.generate(with_profile(f"--lua-desync={value} ^\n"))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("unsafe/unknown winws2 argument", result.stderr + result.stdout)
                self.assertFalse(output.exists())

    def test_code_running_desync_functions_are_rejected(self):
        for desync in (
            "--lua-desync=luaexec:code=os.exit()",
            "--lua-desync=orchestrate:func=fake",
            "--lua-desync=fake:blob=tls_4pda:fool=load",
            "--lua-desync=fake:blob=tls_4pda:ipfrag=dofile",
        ):
            with self.subTest(desync=desync):
                _, output, result = self.generate(with_profile(f"{desync} ^\n"))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("unsafe/unknown winws2 argument", result.stderr + result.stdout)
                self.assertFalse(output.exists())

    def test_lua_outside_the_bundle_is_rejected(self):
        body = STRATEGY.replace('@"%LUA%zapret-lib.lua"', '@"C:\\Temp\\evil.lua"')
        _, output, result = self.generate(body)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Lua outside the lua directory", result.stderr + result.stdout)
        self.assertFalse(output.exists())

    def test_blob_paths_outside_the_bundle_are_rejected(self):
        _, output, result = self.generate(with_profile("--blob=evil:@C:\\Windows\\win.ini ^\n"))

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unsafe/unknown winws2 argument", result.stderr + result.stdout)
        self.assertFalse(output.exists())

    def test_every_unknown_flag_is_reported_in_one_run(self):
        # One channel run must show the whole new upstream set,
        # otherwise the allowlist gets fixed blindly one flag per build.
        _, output, result = self.generate(with_profile("--unknown-one=1 ^\n--unknown-two=2 ^\n"))

        self.assertNotEqual(result.returncode, 0)
        report = result.stderr + result.stdout
        self.assertIn("--unknown-one=1", report)
        self.assertIn("--unknown-two=2", report)
        self.assertFalse(output.exists())

    def test_unknown_elevated_winws_flag_is_rejected(self):
        for flag in (
            "--debug=@C:\\Windows\\Temp\\ninety-should-not-write.log",
            "--writable=C:\\Windows",
            "--wf-raw=true",
            "--hostlist-auto=%LISTS%list-general.txt",
        ):
            with self.subTest(flag=flag):
                _, output, result = self.generate(with_profile(f"{flag} ^\n"))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("unsafe/unknown winws2 argument", result.stderr + result.stdout)
                self.assertFalse(output.exists())

    def test_zapret1_strategies_are_refused(self):
        body = '@echo off\nstart "" "%~dp0bin\\winws.exe" --wf-tcp=80 --dpi-desync=fake --new\n'
        _, output, result = self.generate(body)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("zapret1", result.stderr + result.stdout)
        self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()

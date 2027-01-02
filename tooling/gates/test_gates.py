# Each gate in gates.py, shown failing on a planted case and passing without it: a check that
# cannot fail proves nothing. Run: python3 -I tooling/gates/test_gates.py
import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gates  # noqa: E402

REAL = {k: getattr(gates, k) for k in ("ROOT", "LINT_BASELINE", "WAITS_BASELINE", "PURITY_ALLOWED", "SUITES", "LISTS", "WORKFLOW")}


class Tree(unittest.TestCase):
    """A repository of the test's own, with the gates pointed at it."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="gates-"))
        gates.ROOT = self.root
        gates.LINT_BASELINE = self.root / "lint-baseline.tsv"
        gates.WAITS_BASELINE = self.root / "waits-baseline.tsv"
        gates.PURITY_ALLOWED = self.root / "purity-allowed.tsv"
        gates.LISTS = self.root / "suites"
        gates.LISTS.mkdir()
        gates._LINES.clear()
        gates.say = lambda text="": None

    def tearDown(self):
        for k, v in REAL.items():
            setattr(gates, k, v)
        gates._LINES.clear()
        shutil.rmtree(self.root)

    def put(self, rel, text):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        gates._LINES.clear()

    def fails(self, fn, *args, says=()):
        with self.assertRaises(gates.Gate) as e:
            fn(*args)
        for s in says:
            self.assertIn(s, str(e.exception))
        return str(e.exception)


def finding(rule, rel, line, fn, snippet):
    return {"rule": rule, "def_name": fn, "span": {"file": rel, "line": line, "snippet": snippet}}


class Lint(Tree):
    SRC = "namespace a\n\nfn f() {\n    let _ = try g()\n}\n"

    def run_lint(self, findings, update=False):
        p = self.root / "lint.json"
        p.write_text(json.dumps({"schema_version": 1, "findings": findings}))
        gates.lint(str(p), update)

    def baseline(self, *rows):
        gates.write_tsv(gates.LINT_BASELINE, ["test"], collections.Counter(rows))

    def test_a_new_discard_fails_and_says_what_to_do(self):
        self.put("apps/a/src/a.blood", self.SRC)
        f = finding("silent_try_discard", "apps/a/src/a.blood", 4, "a.f", "try g()")
        self.fails(self.run_lint, [f], says=("apps/a/src/a.blood:4", "// discard:", "Do not add to the baseline"))

    def test_a_discard_in_the_baseline_passes_and_moving_it_changes_nothing(self):
        self.put("apps/a/src/a.blood", "namespace a\n\n\n\nfn f() {\n    let _ = try g()\n}\n")
        self.baseline(("silent_try_discard", "apps/a/src/a.blood", "a.f", "try g()"))
        self.run_lint([finding("silent_try_discard", "apps/a/src/a.blood", 6, "a.f", "try  g()")])

    def test_a_second_equal_discard_in_one_function_is_new(self):
        self.put("apps/a/src/a.blood", self.SRC)
        self.baseline(("silent_try_discard", "apps/a/src/a.blood", "a.f", "try g()"))
        f = finding("silent_try_discard", "apps/a/src/a.blood", 4, "a.f", "try g()")
        self.fails(self.run_lint, [f, f], says=("1 new findings",))

    def test_a_marked_discard_passes_and_an_empty_reason_fails(self):
        self.put("apps/a/src/a.blood", "namespace a\nfn f() {\n    let _ = try g() // discard: a leftover is removed at start\n}\n")
        self.run_lint([finding("silent_try_discard", "apps/a/src/a.blood", 3, "a.f", "try g()")])
        self.put("apps/a/src/a.blood", "namespace a\nfn f() {\n    // Why it is safe:\n    // discard: the next start removes it\n    let _ = try g()\n}\n")
        self.run_lint([finding("silent_try_discard", "apps/a/src/a.blood", 5, "a.f", "try g()")])
        self.put("apps/a/src/a.blood", "namespace a\nfn f() {\n    let _ = try g() // discard:\n}\n")
        self.fails(self.run_lint, [finding("silent_try_discard", "apps/a/src/a.blood", 3, "a.f", "try g()")], says=("says nothing",))

    def test_a_marker_with_no_discard_under_it_fails(self):
        self.put("apps/a/src/a.blood", "namespace a\nfn f() {\n    // discard: nothing here\n    let x = 1\n}\n")
        self.fails(self.run_lint, [], says=("marks no silent_try_discard",))

    def test_a_finding_that_went_must_leave_the_baseline_and_update_never_adds(self):
        self.put("apps/a/src/a.blood", self.SRC)
        old = ("unused_needs", "apps/a/src/a.blood", "a.old", "pub fn old")
        self.baseline(old)
        self.fails(self.run_lint, [], says=("are gone", "lint --update"))
        new = finding("unused_fails", "apps/a/src/a.blood", 3, "a.f", "fn f")
        self.fails(self.run_lint, [new], True, says=("1 new findings",))
        self.assertEqual(gates.read_tsv(gates.LINT_BASELINE), collections.Counter())
        self.run_lint([], True)

    def test_other_rules_are_not_gated(self):
        self.put("apps/a/src/a.blood", self.SRC)
        self.run_lint([finding("needless_clone", "apps/a/src/a.blood", 4, "a.f", "x.clone()")])


class Waits(Tree):
    def test_a_long_sleep_in_a_test_fails_and_a_reason_or_a_short_one_passes(self):
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    sleep_ms(1_000)\n}\n')
        self.fails(gates.waits, says=("apps/a/src/a_tests.blood:3", "in t", "wait.until"))
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    sleep_ms(1_000) // wait: the idle stop counts a quiet second\n}\n')
        gates.waits()
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    sleep_ms(999)\n    Sys.sleep_ms(20)\n}\n')
        gates.waits()
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    // wait:\n    sleep_ms(2_000)\n}\n')
        self.fails(gates.waits, says=("says nothing",))

    def test_every_form_of_a_literal_sleep_counts(self):
        for call in ("Sys.sleep_ms(5_000)", "std.sys.Clock.sleep(std.time.millis(1500))", "std.sys.Clock.sleep(std.time.seconds(2))"):
            self.put("pkg/a/src/a_tests.blood", f'namespace a\npriv fn helper() {{\n    {call}\n}}\n')
            self.fails(gates.waits, says=("in helper",))

    def test_a_sleep_outside_a_test_file_is_not_this_gates(self):
        self.put("apps/a/src/a.blood", 'namespace a\nfn f() {\n    sleep_ms(10_000)\n}\n')
        gates.waits()

    def test_the_baseline_holds_old_ones_and_must_lose_gone_ones(self):
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    sleep_ms(3_000)\n}\n')
        gates.write_tsv(gates.WAITS_BASELINE, ["test"], collections.Counter([("apps/a/src/a_tests.blood", "t", "sleep_ms(3_000)")]))
        gates.waits()
        self.put("apps/a/src/a_tests.blood", 'namespace a\ntest "t" {\n    wait()\n}\n')
        self.fails(gates.waits, says=("are gone",))
        gates.waits(update=True)
        gates.waits()


class Kills(Tree):
    def test_the_keeper_kill_that_ended_a_desktop_session_fails(self):
        # What `bk_keeper` did, over several lines and with no shell word: the proxy's parent from
        # its stat, then SIGKILL.
        self.put("apps/a/src/a_tests.blood", """namespace a
priv fn bk_keeper(proxy: u64) needs { linux.Sys, std.sys.Fs } {
    let stat = std.sys.Fs.read_text("/proc/$proxy/stat") ?? ""
    let after = stat.split(") ")
    let victim = std.num.parse_u64((after.get_cloned(1) ?? "").split(" ").get_cloned(1) ?? "") ?? 0
    if victim > 1 { let _ = linux.Sys.kill(victim.to_i64(), 9) }
}
""")
        self.fails(gates.kills, says=("apps/a/src/a_tests.blood:3", "apps/a/src/a_tests.blood:6", "pkg/testkill"))

    def test_each_way_to_signal_fails_unless_it_is_testkill_a_held_child_or_kill_0(self):
        for line in (
            "    let _ = try std.sys.Process.kill(pid, 9)",
            "    let _ = linux.Sys.pidfd_kill(fd, 9)",
            '    let _ = sh("kill -9 $pid")',
            '    let _ = sh("kill -STOP ${r.pid}")',
            '    let _ = sh("pkill -9 -f token")',
            '    let _ = sh("killall mend-node")',
            '    let _ = sh("kill -9 $$PPID")',
        ):
            self.put("apps/a/src/a_tests.blood", f"namespace a\nfn f() {{\n{line}\n}}\n")
            self.fails(gates.kills, says=("apps/a/src/a_tests.blood:3",))
        for line in (
            "    let _ = testkill.kill(pid, it, 9)",
            "    let _ = try std.sys.Process.kill(child.pid().to_u64(), 9)",
            '    let alive = sh("kill -0 $pid 2>/dev/null")',
            "    // kill: inside the workspace, whose pids are its own\n    let _ = sh(\"pkill -f flood.py\")",
        ):
            self.put("apps/a/src/a_tests.blood", f"namespace a\nfn f() {{\n{line}\n}}\n")
            gates.kills()
        self.put("apps/a/src/a_tests.blood", 'namespace a\nfn f() {\n    let _ = sh("pkill -f x") // kill:\n}\n')
        self.fails(gates.kills, says=("says nothing",))

    def test_product_code_is_not_a_tests_but_every_script_is(self):
        self.put("apps/a/src/keeper.blood", "namespace a\nfn f() { let _ = std.sys.Process.kill(pid, 15) }\n")
        gates.kills()
        self.put("tooling/x.sh", "#!/bin/sh\nkill \"$child\"\n")
        self.fails(gates.kills, says=("tooling/x.sh:2",))
        self.put("tooling/x.sh", "#!/bin/sh\n# kill: its own child, started above\nkill \"$child\"\n")
        gates.kills()
        self.put("tooling/x.py", "import os\nos.kill(pid, 9)\n")
        self.fails(gates.kills, says=("tooling/x.py:2",))
        self.put("tooling/x.py", "import os\n")
        self.put("web/e2e/rig.ts", "process.kill(pid, 'SIGKILL');\n")
        self.fails(gates.kills, says=("web/e2e/rig.ts:1",))
        self.put("web/e2e/rig.ts", "child.kill('SIGTERM');\n")
        self.put("pkg/testkill/src/testkill.blood", "fn f() { let _ = linux.Sys.pidfd_kill(fd, 9); let s = \"/proc/$p/stat\" }\n")
        gates.kills()


class RunEnv(unittest.TestCase):
    def test_a_suite_run_may_start_and_signal_processes_and_nothing_else_is_given_the_switch(self):
        env = gates.run_env({"PATH": "/bin", "MEND_TEST_MAY_KILL": "0"})
        self.assertEqual(env["MEND_TEST_MAY_KILL"], "1")
        self.assertEqual(env["BLOOD_NO_VERDICT_CACHE"], "1")
        self.assertEqual(env["PATH"], "/bin")
        # The switch is the run's alone: making it changes nothing of gates.py's own environment.
        before = dict(os.environ)
        gates.run_env()
        self.assertEqual(dict(os.environ), before)


class Starts(Tree):
    def test_a_test_file_that_starts_a_process_names_where_the_switch_is_checked(self):
        spawn = 'test "t" {\n    let c = std.sys.spawn_io(cmd, std.sys.SpawnOptions.piped())?\n}\n'
        self.put("apps/a/src/a_tests.blood", spawn)
        self.fails(gates.starts, says=("apps/a/src/a_tests.blood:2", "MEND_TEST_MAY_KILL", "START_OWN"))
        self.put("apps/a/src/a_tests.blood", 'test "t" {\n    let c = std.sys.command("docker")\n    sh("docker run --rm x")\n}\n')
        self.fails(gates.starts, says=("apps/a/src/a_tests.blood:3",))
        # Through a guarded entry, or checked at its start: passes.
        self.put("apps/a/src/a_tests.blood", 'test "t" {\n    let .Some(k) = needs_node(name) else { return }\n' + spawn.split("\n")[1] + "\n}\n")
        gates.starts()
        self.put("apps/a/src/a_tests.blood", 'test "t" {\n    let barred = testkill.may_not_here()\n' + spawn.split("\n")[1] + "\n}\n")
        gates.starts()
        # One that holds a child of its own, listed with its reason: passes.
        self.put("apps/a/src/a_tests.blood", spawn)
        gates.START_OWN["apps/a/src/a_tests.blood"] = "one child of its own"
        try:
            gates.starts()
        finally:
            del gates.START_OWN["apps/a/src/a_tests.blood"]


class ServerDatabase(Tree):
    def test_a_db_test_of_the_servers_that_takes_the_stores_database_straight_fails_and_one_through_its_guard_passes(self):
        straight = 'test "t" {\n    let .Some(url) = store.test_database_url("t") else {\n        assert store.database_unset()\n        return\n    }\n}\n'
        self.put("apps/mend-server/src/a_tests.blood", straight)
        self.fails(gates.starts, says=("apps/mend-server/src/a_tests.blood:2", "apps/mend-server/src/a_tests.blood:3", "server_database_url", "MEND_TEST_MAY_KILL"))
        # Through the server's guard: passes.
        self.put("apps/mend-server/src/a_tests.blood", straight.replace("store.test_database_url", "server_database_url").replace("store.database_unset", "server_database_unset"))
        gates.starts()
        # The guard itself, and another package's tests, take the store's helpers: they pass.
        self.put("apps/mend-server/src/harness_tests.blood", straight)
        self.put("pkg/store/src/a_tests.blood", straight)
        gates.starts()


class Ports(Tree):
    def test_a_fixed_port_in_the_ephemeral_range_fails_and_one_below_or_with_a_reason_passes(self):
        self.put(".github/workflows/blood.yml", "jobs:\n  a:\n    steps:\n      - run: tooling/s3-standin.sh mend-ci-s3 39000 out.env tls\n")
        self.fails(gates.ports, says=(".github/workflows/blood.yml:4", "port 39000", "address already in use"))
        self.put(".github/workflows/blood.yml", "jobs:\n  a:\n    steps:\n      - run: tooling/s3-standin.sh mend-ci-s3 29000 out.env tls\n")
        gates.ports()
        self.put("tooling/x.sh", "#!/bin/sh\ncurl http://127.0.0.1:45000/\n")
        self.fails(gates.ports, says=("tooling/x.sh:2",))
        self.put("tooling/x.sh", "#!/bin/sh\n# port: the stand-in asks the kernel for it and writes it here\ncurl http://127.0.0.1:45000/\n")
        gates.ports()
        # Big numbers that are not ports are not this gate's.
        self.put("tooling/x.sh", "#!/bin/sh\nMEND_SAVES_OUTAGE_MS=60000 read 65536\n")
        gates.ports()


class Binaries(Tree):
    def git(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        subprocess.run(["git", "-C", str(self.root), *args], env=env, check=True, capture_output=True)

    def test_outside_a_git_checkout_it_fails_in_words_and_never_passes(self):
        self.put("apps/a/src/main.blood", "fn main() {}\n")
        said = self.fails(gates.binaries, says=("needs a git checkout", str(self.root)))
        self.assertNotIn("Traceback", said)

    def test_a_tracked_program_or_big_file_fails_and_an_ignored_or_allowed_one_passes(self):
        self.git("init", "-q")
        self.put("apps/a/src/main.blood", "fn main() {}\n")
        self.git("add", "-A")
        gates.binaries()
        # A program built beside its package and staged: refused, as Mach-O is.
        (self.root / "apps/a/a").write_bytes(b"\x7fELF\x02\x01\x01" + bytes(64))
        (self.root / "apps/a/a-mac").write_bytes(b"\xcf\xfa\xed\xfe" + bytes(64))
        self.git("add", "-A")
        self.fails(gates.binaries, says=("apps/a/a: a compiled program", "apps/a/a-mac: a compiled program", "git rm --cached"))
        # Out of the index and ignored: passes, though the file is still on disk.
        self.git("rm", "-q", "--cached", "apps/a/a", "apps/a/a-mac")
        self.put(".gitignore", "/apps/a/a\n/apps/a/a-mac\n")
        self.git("add", "-A")
        gates.binaries()
        # A big file of text: refused unless it is on the list.
        self.put("docs/big.json", "x" * (gates.BIG_BYTES + 1))
        self.git("add", "-A")
        self.fails(gates.binaries, says=("docs/big.json:", "BIG_ALLOWED"))
        gates.BIG_ALLOWED = {"docs/big.json": "the test's own"}
        try:
            gates.binaries()
        finally:
            gates.BIG_ALLOWED = {}


class Purity(Tree):
    def pkg(self, rel, manifest, files):
        self.put(f"{rel}/package.blood", manifest)
        for name, text in files.items():
            self.put(f"{rel}/src/{name}", text)

    def allow(self, *rows):
        self.put("purity-allowed.tsv", "# test\n" + "".join("\t".join(r) + "\n" for r in rows))

    def test_an_extern_service_in_a_pure_package_fails_unless_allowed(self):
        self.pkg("pkg/c", 'Package { name: "c", caps: [] }', {"c.blood": "namespace c\npub extern service Sys {\n}\n"})
        self.allow()
        self.fails(gates.purity, says=("c has `caps: []`", "pkg/c/src/c.blood:2: extern service"))
        self.allow(("c", "c", "the zstd library"))
        gates.purity()

    def test_a_host_service_in_needs_fails_but_not_in_a_test_nor_a_package_with_caps(self):
        self.pkg("pkg/p", 'Package {\n    name: "p"\n    caps: []\n    deps: [Dep { name: "q", caps: [.Clock] }]\n}', {
            "p.blood": "namespace p\npub fn now() -> u64 needs {\n    std.sys.Clock\n} { 0 }\n",
            "p_tests.blood": "namespace p\npriv fn t() needs { std.sys.Fs } {}\n",
        })
        self.pkg("pkg/q", 'Package { name: "q", caps: [.Clock] }', {"q.blood": "namespace q\npub fn now() needs { std.sys.Clock } {}\n"})
        self.allow()
        text = self.fails(gates.purity, says=("p has `caps: []`", "pkg/p/src/p.blood:2: needs std.sys.Clock"))
        self.assertNotIn("Fs", text)
        self.assertNotIn("q has", text)

    def test_a_nested_package_is_judged_on_its_own(self):
        self.pkg("pkg/p", 'Package { name: "p", caps: [] }', {"p.blood": "namespace p\n"})
        self.pkg("pkg/p/inner", 'Package { name: "p.inner", caps: [.Fs] }', {"i.blood": "namespace p.inner\npub fn f() needs { std.sys.Fs } {}\n"})
        self.allow()
        gates.purity()

    def test_a_dependency_allowed_ffi_must_itself_be_allowed_c(self):
        self.pkg("pkg/p", 'Package { name: "p", caps: [], deps: [Dep { name: "z", caps: [], allow_ffi: true }] }', {"p.blood": "namespace p\n"})
        self.pkg("pkg/z", 'Package { name: "z", caps: [.Fs] }', {"z.blood": "namespace z\n"})
        self.allow()
        self.fails(gates.purity, says=("depends on z with allow_ffi",))

    def test_an_allowed_row_no_longer_needed_fails(self):
        self.pkg("pkg/p", 'Package { name: "p", caps: [] }', {"p.blood": "namespace p\n"})
        self.allow(("p", "c", "it used to have C"))
        self.fails(gates.purity, says=("no longer holds c",))

    def test_a_package_without_caps_fails(self):
        self.pkg("pkg/p", 'Package { name: "p" }', {"p.blood": "namespace p\n"})
        self.allow()
        self.fails(gates.purity, says=("has no `caps` list",))


GOOD_WORKFLOW = """name: x
jobs:
  a:
    runs-on: ubuntu-24.04
  b-c:
    needs: [a]
    runs-on: ubuntu-24.04
  check:
    name: Check
    if: always()
    needs: [a, b-c]
    runs-on: ubuntu-24.04
    steps:
      - env:
          NEEDS: ${{ toJSON(needs) }}
        run: x
"""


class Workflow(unittest.TestCase):
    def setUp(self):
        self.say = gates.say
        gates.say = lambda text="": None

    def tearDown(self):
        gates.say = self.say

    def test_the_real_workflow_passes(self):
        gates.workflow()

    def test_a_job_check_does_not_need_fails(self):
        gates.workflow(GOOD_WORKFLOW)
        bad = GOOD_WORKFLOW.replace("  check:", "  d:\n    runs-on: ubuntu-24.04\n  check:")
        with self.assertRaises(gates.Gate) as e:
            gates.workflow(bad)
        self.assertIn("add to its needs: d", str(e.exception))

    def test_check_that_does_not_always_run_fails(self):
        with self.assertRaises(gates.Gate) as e:
            gates.workflow(GOOD_WORKFLOW.replace("    if: always()\n", ""))
        self.assertIn("always()", str(e.exception))

    def test_needs_fails_on_any_result_but_success(self):
        gates.needs_ok(json.dumps({"a": {"result": "success"}, "b": {"result": "success"}}))
        for bad in ("failure", "skipped", "cancelled"):
            with self.assertRaises(gates.Gate):
                gates.needs_ok(json.dumps({"a": {"result": "success"}, "b": {"result": bad}}))
        with self.assertRaises(gates.Gate):
            gates.needs_ok("{}")


def choice(name, stop="Complete", stderr="", cached=False, refusal="", detail=""):
    return {"name": name, "refusal": refusal, "cached": cached,
            "observation": {"stop": stop, "stdout": "", "stderr": stderr, "detail": detail, "rerun": ""}}


def run_json(choices, **top):
    d = {"choices": choices, "exclusions": [], "refusals": [], "skipped": 0, "refused": 0, "omitted": 0,
         "cached": 0, "failed": 0, "ok": True, "exit_code": 0}
    d.update(top)
    return d


class Bounds(Tree):
    SRC = '''namespace a.b

@tag("vm")
@timeout(ms: 1_800_000)
test "slow" {
}

test "plain" {
}

@timeout(ms: 5_000)
@tag("x")
test "quick" {
}
'''

    def test_each_tests_own_limit_is_read_by_its_name(self):
        self.put("apps/a/src/a_tests.blood", self.SRC)
        self.assertEqual(gates.own_limits(), {"a.b.slow": 1_800_000, "a.b.plain": gates.DEFAULT_TEST_MS, "a.b.quick": 5_000})

    def test_only_a_limit_longer_than_the_bound_is_lowered(self):
        self.put("apps/a/src/a_tests.blood", self.SRC)
        self.assertEqual(gates.capped(["a.b.slow", "a.b.plain", "a.b.quick"], 900), ["--timeout", "a.b.slow=900"])
        self.assertEqual(gates.capped(["a.b.slow", "a.b.plain", "a.b.quick"], 10), ["--timeout", "a.b.slow=10", "--timeout", "a.b.plain=10"])


class Judge(Tree):
    def test_a_suites_shown_lines_come_from_every_test_passed_or_failed(self):
        failed = choice("a.two", stderr="measured: a short connection 9 ms\nother\n")
        failed["observation"]["stop"] = "Failed"
        data = run_json([choice("a.one", stderr="measured: a short connection 7 ms\n"), failed])
        self.assertEqual(gates.shown({"show": "^measured: a short"}, data), ["measured: a short connection 7 ms", "measured: a short connection 9 ms"])
        self.assertEqual(gates.shown({}, data), [])

    def test_a_clean_run_of_exactly_its_list_passes(self):
        gates.judge("s", "s", run_json([choice("a.one"), choice("a.two")]), ["a.one", "a.two"])

    def test_a_test_that_vanished_or_appeared_fails(self):
        self.fails(gates.judge, "s", "s", run_json([choice("a.one")]), ["a.one", "a.two"], says=("no longer ran 1", "a.two", "lists --update s"))
        self.fails(gates.judge, "s", "s", run_json([choice("a.one"), choice("a.new")]), ["a.one"], says=("does not name", "a.new"))

    def test_a_test_that_skipped_itself_fails(self):
        c = choice("a.one", stderr='SKIPPED (not passed): "x" runs the built CLI; set MEND_CLI_BIN\n')
        self.fails(gates.judge, "s", "s", run_json([c]), ["a.one"], says=("skipped itself", "MEND_CLI_BIN"))

    def test_a_cached_or_refused_test_fails(self):
        self.fails(gates.judge, "s", "s", run_json([choice("a.one", cached=True)], cached=1), ["a.one"], says=("cached",))
        self.fails(gates.judge, "s", "s", run_json([choice("a.one", refusal="[check] rejected")], refused=1), ["a.one"], says=("refused: a.one",))

    def test_a_real_failed_run_names_each_failure_and_the_skip(self):
        data = json.loads((HERE / "testdata" / "failed-run.json").read_text())
        want = [c["name"] for c in data["choices"]] + ["wait.planted: skipped"]
        text = self.fails(gates.judge, "s", "s", data, want, says=(
            "failed: wait.planted: fails", "5 != 99", "failed: wait.planted: traps", "bounds_check",
            "exclusions", "1 tests skipped", "wait.planted: skipped",
        ))
        self.assertNotIn("failed: wait.a condition already true", text)


class Lists(Tree):
    """Suite lists: one file for a plain suite, one for each package for a split one."""

    def setUp(self):
        super().setUp()
        gates.SUITES = self.root / "suites.json"
        self.put("suites.json", json.dumps({
            "big": {"why": "many tests", "args": ["."], "split": True},
            "small": {"why": "few tests", "args": ["."]},
        }))
        self.picked = {
            "big": [("a.one", "apps/a/src/a_tests.blood"), ("a.two", "apps/a/src/b_tests.blood"),
                    ("b.one", "pkg/b/c/src/c_tests.blood")],
            "small": [("s.one", "apps/s/src/s_tests.blood")],
        }
        gates.selected_paths = lambda name, args: sorted(self.picked[name])

    def tearDown(self):
        gates.selected_paths = REAL_SELECTED_PATHS
        super().tearDown()

    def test_update_writes_a_file_for_each_package_and_run_reads_them_together(self):
        gates.lists(update=True)
        self.assertEqual(gates.read_list(gates.LISTS / "big" / "apps" / "a.txt"), ["a.one", "a.two"])
        self.assertEqual(gates.read_list(gates.LISTS / "big" / "pkg" / "b" / "c.txt"), ["b.one"])
        self.assertIn("of pkg/b/c that suite `big`", (gates.LISTS / "big" / "pkg" / "b" / "c.txt").read_text())
        self.assertFalse((gates.LISTS / "big.txt").exists())
        self.assertEqual(gates.read_list(gates.LISTS / "small.txt"), ["s.one"])
        self.assertEqual(gates.committed_list("big"), ["a.one", "a.two", "b.one"])
        gates.lists()

    def test_a_new_test_fails_and_names_its_package_s_file(self):
        gates.lists(update=True)
        self.picked["big"].append(("a.three", "apps/a/src/a_tests.blood"))
        self.fails(gates.lists, says=("suites/big/apps/a.txt", "a.three", "does not name"))

    def test_a_new_test_in_a_package_with_no_file_fails(self):
        gates.lists(update=True)
        self.picked["big"].append(("d.one", "apps/d/src/d_tests.blood"))
        self.fails(gates.lists, says=("suites/big/apps/d.txt", "d.one"))

    def test_a_test_that_vanished_fails(self):
        gates.lists(update=True)
        self.picked["big"].remove(("a.two", "apps/a/src/b_tests.blood"))
        self.fails(gates.lists, says=("suites/big/apps/a.txt", "no longer selects 1", "a.two"))

    def test_a_package_whose_tests_all_went_leaves_a_stale_file_that_fails(self):
        gates.lists(update=True)
        self.picked["big"].remove(("b.one", "pkg/b/c/src/c_tests.blood"))
        self.fails(gates.lists, says=("suites/big/pkg/b/c.txt is stale", "b.one"))
        gates.lists(update=True)
        self.assertFalse((gates.LISTS / "big" / "pkg" / "b" / "c.txt").exists())
        gates.lists()

    def test_a_test_moved_to_another_package_fails_in_both(self):
        gates.lists(update=True)
        self.picked["big"].remove(("a.two", "apps/a/src/b_tests.blood"))
        self.picked["big"].append(("a.two", "pkg/b/c/src/moved_tests.blood"))
        self.fails(gates.lists, says=("suites/big/apps/a.txt", "suites/big/pkg/b/c.txt"))

    def test_a_split_suite_s_old_single_list_fails(self):
        gates.lists(update=True)
        self.put("suites/big.txt", "a.one\na.two\nb.one\n")
        self.fails(gates.lists, says=("suites/big.txt", "a list for each package"))

    def test_a_split_suite_with_no_lists_fails(self):
        gates.lists(update=True)
        shutil.rmtree(gates.LISTS / "big")
        self.fails(gates.lists, says=("suite big has no lists",))
        self.assertIsNone(gates.committed_list("big"))

    def test_a_folder_of_a_suite_that_is_not_split_fails(self):
        gates.lists(update=True)
        self.put("suites/small/apps/s.txt", "s.one\n")
        self.fails(gates.lists, says=("suites/small/", "no split suite"))
        shutil.rmtree(gates.LISTS / "small")
        self.put("suites/gone/apps/s.txt", "s.one\n")
        self.fails(gates.lists, says=("suites/gone/", "no split suite"))

    def test_a_plain_suite_keeps_its_one_list(self):
        gates.lists(update=True)
        self.picked["small"].append(("s.two", "apps/s/src/s_tests.blood"))
        self.fails(gates.lists, says=("suites/small.txt", "s.two"))

    def test_a_test_in_a_file_outside_src_goes_by_its_folder(self):
        self.assertEqual(gates.package_of("apps/a/src/x/y_tests.blood"), "apps/a")
        self.assertEqual(gates.package_of("tests/e2e/z_tests.blood"), "tests/e2e")

    def test_split_must_be_true_or_false(self):
        self.put("suites.json", json.dumps({"big": {"why": "w", "args": ["."], "split": "yes"}}))
        self.fails(gates.suites, says=("`split`",))


REAL_SELECTED_PATHS = gates.selected_paths


class ApiDoc(Tree):
    def server(self, text, revision=None):
        """A stand-in server: `api-doc` writes `text`, and `api-revision` its SHA-256, or `revision`."""
        import hashlib
        doc = self.root / "server-doc.json"
        doc.write_text(text, encoding="utf-8")
        rev = revision if revision is not None else hashlib.sha256(text.encode()).hexdigest()
        p = self.root / "server.sh"
        p.write_text(f"#!/bin/sh\nif [ \"$1\" = api-revision ]; then echo '{rev}'; else cat '{doc}'; fi\n", encoding="utf-8")
        p.chmod(0o755)
        return p

    def test_the_document_the_server_writes_passes(self):
        doc = '{\n  "openapi": "3.1.0"\n}\n'
        self.put("docs/api/openapi.json", doc)
        gates.api_doc(self.server(doc))

    def test_a_server_whose_revision_is_not_the_document_s_hash_fails(self):
        doc = '{\n  "openapi": "3.1.0"\n}\n'
        self.put("docs/api/openapi.json", doc)
        self.fails(gates.api_doc, self.server(doc, revision="blood-api-1"), says=("SHA-256", "blood-api-1"))

    def test_another_document_fails_and_names_the_line(self):
        self.put("docs/api/openapi.json", '{\n  "openapi": "3.1.0"\n}\n')
        self.fails(gates.api_doc, self.server('{\n  "openapi": "3.2.0"\n}\n'), says=("line 2", "3.2.0", "--update"))

    def test_no_document_fails_and_update_writes_it(self):
        s = self.server('{}\n')
        self.fails(gates.api_doc, s, says=("is not the document",))
        gates.api_doc(s, update=True)
        gates.api_doc(s)
        self.assertFalse((self.root / "pkg" / "api" / "src" / "revision.blood").exists())



if __name__ == "__main__":
    unittest.main(verbosity=2)

# The gates CI keeps mistakes out with, and what a person does when one fails. Each says what it
# found by file, function and text, and what to do about it. `docs/blood-gates.md` says why each
# exists. Python 3.10 or newer, the standard library only.
#
#   python3 -I tooling/gates/gates.py static            every check below that needs no test run
#   python3 -I tooling/gates/gates.py lint [--update]   new silent_try_discard, unused_needs, unused_fails
#   python3 -I tooling/gates/gates.py purity            caps: [] packages hold no C and need no host
#   python3 -I tooling/gates/gates.py waits [--update]  a sleep of a second or more says `// wait:`
#   python3 -I tooling/gates/gates.py workflow          the Check job needs every other job
#   python3 -I tooling/gates/gates.py binaries          no compiled program, nor a big file, is tracked
#   python3 -I tooling/gates/gates.py lists [--update] [SUITE...]
#                                                       each suite's committed list is what it selects
#   python3 -I tooling/gates/gates.py run SUITE [--label NAME] [--timeout SEC]
#                                                       runs a suite and checks what ran, from its JSON
#
# `--update` only ever takes findings out of a baseline: a new one is fixed or marked at its place.
import argparse
import collections
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
LINT_BASELINE = HERE / "lint-baseline.tsv"
WAITS_BASELINE = HERE / "waits-baseline.tsv"
PURITY_ALLOWED = HERE / "purity-allowed.tsv"
SUITES = HERE / "suites.json"
LISTS = HERE / "suites"
WORKFLOW = ROOT / ".github" / "workflows" / "blood.yml"
ME = "python3 -I tooling/gates/gates.py"

GATED_RULES = ("silent_try_discard", "unused_needs", "unused_fails")
# The marker that says a dropped failure is meant, and the one for a long sleep.
DISCARD = "// discard:"
WAIT = "// wait:"


class Gate(Exception):
    """A gate that failed: what it says is for the person who reads the log."""


def say(text=""):
    print(text, flush=True)


def blood_flags():
    # CI refuses a lock that is out of date; a person's checkout may be mid-change.
    return ["--frozen"] if os.environ.get("CI") == "true" else []


def norm(text):
    return re.sub(r"\s+", " ", text).strip()


def read_tsv(path):
    """The rows of a baseline, skipping comments: a multiset of tab-separated tuples."""
    rows = collections.Counter()
    if not path.exists():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        rows[tuple(line.split("\t"))] += 1
    return rows


def write_tsv(path, header, rows):
    lines = [f"# {h}" for h in header]
    for row in sorted(rows.elements()):
        lines.append("\t".join(row))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


_LINES = {}


def source_lines(rel):
    if rel not in _LINES:
        try:
            _LINES[rel] = (ROOT / rel).read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            _LINES[rel] = []
    return _LINES[rel]


def marker_at(rel, line, marker):
    """The reason a `marker` comment gives for line `line` (1-based) of `rel`: at the end of the
    line, or in the comment lines right above it. None when there is no marker; "" when the
    marker says nothing after it."""
    lines = source_lines(rel)
    if not 1 <= line <= len(lines):
        return None
    i = line - 1
    if marker in lines[i]:
        return lines[i].split(marker, 1)[1].strip()
    i -= 1
    while i >= 0 and lines[i].lstrip().startswith("//"):
        if marker in lines[i]:
            return lines[i].split(marker, 1)[1].strip()
        i -= 1
    return None


def markers_in(rel, marker):
    """The lines a `marker` comment stands for: its own when it ends a line of code, or the first
    line of code under its comment block."""
    lines = source_lines(rel)
    out = []
    for i, text in enumerate(lines):
        if marker not in text:
            continue
        code = text.split("//", 1)[0].strip()
        if code:
            out.append(i + 1)
            continue
        j = i + 1
        while j < len(lines) and lines[j].lstrip().startswith("//"):
            j += 1
        out.append(j + 1)
    return out


def blood_files(pattern="*.blood"):
    for top in ("apps", "pkg"):
        for p in sorted((ROOT / top).rglob(pattern)):
            if "/.blood/" in str(p) or "/vendor/" in str(p):
                continue
            yield p.relative_to(ROOT).as_posix()


# --- lint -------------------------------------------------------------------------------------


def lint_findings(from_file=None):
    if from_file:
        data = json.loads(Path(from_file).read_text(encoding="utf-8"))
    else:
        r = subprocess.run(["blood", *blood_flags(), "--json", "lint"], cwd=ROOT, capture_output=True, text=True)
        try:
            data = json.loads(r.stdout)
        except json.JSONDecodeError:
            raise Gate(f"`blood --json lint` gave no JSON (exit {r.returncode}):\n{r.stdout[-4000:]}\n{r.stderr[-4000:]}")
        if r.returncode != 0:
            raise Gate(f"`blood lint` failed (exit {r.returncode}): run `blood lint` and fix what it says.\n{r.stderr[-4000:]}")
    if data.get("schema_version") != 1 or "findings" not in data:
        raise Gate("`blood --json lint` changed its shape: this gate reads schema_version 1. Read the new one and update gates.py.")
    return data["findings"]


def lint(from_file=None, update=False):
    findings = lint_findings(from_file)
    current = collections.Counter()
    places = collections.defaultdict(list)
    marked = set()
    problems = []
    for f in findings:
        rule = f.get("rule", "")
        if rule not in GATED_RULES:
            continue
        span = f.get("span", {})
        rel, line = span.get("file", ""), int(span.get("line", 0))
        key = (rule, rel, f.get("def_name", ""), norm(span.get("snippet", "")))
        if rule == "silent_try_discard":
            why = marker_at(rel, line, DISCARD)
            if why is not None:
                marked.add((rel, line))
                if not why:
                    problems.append(f"{rel}:{line}: `{DISCARD}` says nothing: say what makes losing this failure safe.")
                continue
        current[key] += 1
        places[key].append(f"{rel}:{line}")
    # A marker that stands for no discard is a word that says more than is known.
    for rel in blood_files():
        for line in markers_in(rel, DISCARD):
            if (rel, line) not in marked:
                problems.append(f"{rel}:{line}: `{DISCARD}` marks no silent_try_discard here: move it to the discard it explains, or remove it.")
    base = read_tsv(LINT_BASELINE)
    new = current - base
    gone = base - current
    if update:
        write_tsv(LINT_BASELINE, LINT_HEADER, base & current)
        say(f"lint: the baseline lost {sum(gone.values())} findings that are gone; it never gains any.")
        gone = collections.Counter()
    if new:
        problems.append(lint_new_text(new, places))
    if gone:
        rows = "\n".join("  " + "  ".join(k) for k in sorted(gone.elements()))
        problems.append(
            f"{sum(gone.values())} findings in {LINT_BASELINE.relative_to(ROOT)} are gone, which is good. Take them out of it:\n"
            f"  {ME} lint --update\n{rows}"
        )
    if problems:
        raise Gate("lint:\n" + "\n\n".join(problems))
    say(f"lint: no new {', '.join(GATED_RULES)}; {sum(base.values())} left in the baseline, {len(marked)} discards marked with their reason.")


LINT_HEADER = [
    "The silent_try_discard, unused_needs and unused_fails findings `blood lint` had when the gate began.",
    "Rule, file, function and the code, tab-separated, so moving a line does not change it.",
    "This file only shrinks: fix or mark a new finding at its place. `gates.py lint --update` drops gone ones.",
]


def lint_new_text(new, places):
    rows = []
    for key in sorted(new):
        rule, rel, fn, snippet = key
        for place in places[key][-new[key]:]:
            rows.append(f"  {rule}  {place}  in {fn}\n      {snippet}")
    return (
        f"{sum(new.values())} new findings that {LINT_BASELINE.relative_to(ROOT)} does not hold:\n"
        + "\n".join(rows)
        + f"""

What to do with each:
  silent_try_discard: a failure is dropped without a word. Pass it on with `?`, act on it in a
    `catch`, or log it. If losing it is safe, say why at the place, at the end of the line or in
    the comment right above it:
        let _ = try std.sys.Fs.remove(tmp) {DISCARD} a leftover is removed at the next start
    A reason that is not true is worse than none: say what makes it safe, not that it is.
  unused_needs, unused_fails: the row names a service or a failure the body never uses. Take it
    out of `needs {{ }}` or `fails {{ }}`, and out of the callers' rows it reached.
Do not add to the baseline. If you only moved or renamed the code, the old line shows as gone
and the new one as new: mark the new one with its reason, then run `{ME} lint --update`."""
    )


# --- purity -----------------------------------------------------------------------------------

NEEDS_RE = re.compile(r"\bneeds\s*\{([^}]*)\}", re.S)
HOST_RE = re.compile(r"\bstd\.sys\.([A-Z][A-Za-z]*)")


def manifest(path):
    text = re.sub(r"//[^\n]*", "", path.read_text(encoding="utf-8"))
    name = re.search(r'\bname:\s*"([^"]+)"', text).group(1)
    # Take out the deps, whose own `caps:` are not the package's, before reading its own.
    deps_text = text
    split = re.split(r"\btest_deps\s*:", text, maxsplit=1)
    prod = split[0]
    no_deps = re.sub(r"Dep\s*\{[^}]*\}", "", prod)
    caps = re.search(r"(?<![A-Za-z_])caps:\s*\[([^\]]*)\]", no_deps)
    caps = [c.strip() for c in caps.group(1).split(",") if c.strip()] if caps else None
    ffi_deps = [m.group(1) for m in re.finditer(r'Dep\s*\{[^}]*name:\s*"([^"]+)"[^}]*allow_ffi:\s*true[^}]*\}', prod)]
    c_sources = "c_sources" in text
    return {"name": name, "caps": caps, "ffi_deps": ffi_deps, "c": c_sources, "text": deps_text}


def purity():
    allowed = {}
    for row in read_tsv(PURITY_ALLOWED):
        if len(row) != 3 or not row[2].strip():
            raise Gate(f"{PURITY_ALLOWED.relative_to(ROOT)}: every row is package, what (c or host:Service), and why: {row}")
        allowed[(row[0], row[1])] = row[2]
    used = set()
    problems = []
    pures = 0
    manifests = sorted(list((ROOT / "apps").rglob("package.blood")) + list((ROOT / "pkg").rglob("package.blood")))
    by_name = {}
    for m in manifests:
        info = manifest(m)
        info["dir"] = m.parent
        by_name[info["name"]] = info
    for name, info in sorted(by_name.items()):
        if info["caps"] is None:
            problems.append(f"{info['dir'].relative_to(ROOT)}/package.blood has no `caps` list: AGENTS.md asks every package for one.")
            continue
        if info["caps"]:
            continue
        pures += 1
        # Its own sources, not those of a package nested under it, nor its tests.
        own = []
        for p in sorted(info["dir"].rglob("*.blood")):
            if p.name.endswith("_tests.blood") or p.name == "package.blood":
                continue
            nearest = p.parent
            while not (nearest / "package.blood").exists():
                nearest = nearest.parent
            if nearest == info["dir"]:
                own.append(p)
        found = collections.defaultdict(list)
        if info["c"]:
            found["c"].append(f"{info['dir'].relative_to(ROOT)}/package.blood: c_sources")
        for p in own:
            text = p.read_text(encoding="utf-8")
            rel = p.relative_to(ROOT).as_posix()
            for i, line in enumerate(text.splitlines(), 1):
                if re.search(r"\bextern\s+service\b", line) and not line.lstrip().startswith("//"):
                    found["c"].append(f"{rel}:{i}: extern service")
            bare = re.sub(r"//[^\n]*", "", text)
            for mm in NEEDS_RE.finditer(bare):
                line = bare.count("\n", 0, mm.start()) + 1
                for svc in HOST_RE.findall(mm.group(1)):
                    found[f"host:{svc}"].append(f"{rel}:{line}: needs std.sys.{svc}")
        for dep in info["ffi_deps"]:
            d = by_name.get(dep)
            if d is None or not (d["c"] or (dep, "c") in allowed):
                found["c"].append(f"depends on {dep} with allow_ffi")
        for what, where in sorted(found.items()):
            if (name, what) in allowed:
                used.add((name, what))
                continue
            problems.append(
                f"{name} has `caps: []`, so it is pure, but holds {'C' if what == 'c' else 'std.sys.' + what[5:]}:\n    "
                + "\n    ".join(where[:8])
                + ("\n    ..." if len(where) > 8 else "")
                + "\n  A pure package says what it needs as a service of its own, which the app provides; C and the"
                "\n  host's services stay in the packages listed in "
                f"{PURITY_ALLOWED.relative_to(ROOT)}. Move it there, or give the package the caps it uses."
            )
    for key in sorted(set(allowed) - used):
        problems.append(f"{PURITY_ALLOWED.relative_to(ROOT)}: {key[0]} no longer holds {key[1]}: take its row out.")
    if problems:
        raise Gate("purity:\n" + "\n\n".join(problems))
    say(f"purity: {pures} packages with `caps: []` hold no C and need no host service, but the {len(allowed)} rows allowed.")


# --- waits ------------------------------------------------------------------------------------

SLEEP_RE = re.compile(
    r"(?:\b|\.)(?:sleep_ms\(\s*(?P<ms>[0-9_]+)\s*\)"
    r"|sleep\(\s*std\.time\.millis\(\s*(?P<ms2>[0-9_]+)\s*\)\s*\)"
    r"|sleep\(\s*std\.time\.seconds\(\s*(?P<s>[0-9_]+)\s*\)\s*\))"
)
FN_RE = re.compile(r'^\s*(?:test\s+"(?P<test>(?:[^"\\]|\\.)*)"|(?:pub\s+|priv\s+)?fn\s+(?P<fn>[A-Za-z_][A-Za-z0-9_.]*))')


def long_sleeps():
    """Every literal sleep of a second or more in a test file: (file, function, call, line)."""
    out = []
    for rel in blood_files("*_tests.blood"):
        fn = ""
        for i, line in enumerate(source_lines(rel), 1):
            m = FN_RE.match(line)
            if m:
                fn = m.group("test") or m.group("fn")
            code = line.split("//", 1)[0]
            for s in SLEEP_RE.finditer(code):
                ms = int((s.group("ms") or s.group("ms2") or "0").replace("_", ""))
                if s.group("s"):
                    ms = int(s.group("s").replace("_", "")) * 1000
                if ms >= 1000:
                    out.append((rel, fn, norm(s.group(0).lstrip(".")), i))
    return out


WAITS_HEADER = [
    "The literal sleeps of a second or more in tests that said no `// wait:` when the gate began.",
    "File, test or function, and the call, tab-separated, so moving a line does not change it.",
    "This file only shrinks: a new one waits for its condition (pkg/wait), or says `// wait:` and why",
    "no event marks the moment. `gates.py waits --update` drops the ones that are gone.",
]


def waits(update=False):
    current = collections.Counter()
    where = collections.defaultdict(list)
    problems = []
    marked = 0
    for rel, fn, call, line in long_sleeps():
        why = marker_at(rel, line, WAIT)
        if why is not None:
            marked += 1
            if not why:
                problems.append(f"{rel}:{line}: `{WAIT}` says nothing: say why no event marks what it waits for.")
            continue
        current[(rel, fn, call)] += 1
        where[(rel, fn, call)].append(line)
    base = read_tsv(WAITS_BASELINE)
    new = current - base
    gone = base - current
    if update:
        write_tsv(WAITS_BASELINE, WAITS_HEADER, base & current)
        say(f"waits: the baseline lost {sum(gone.values())} sleeps that are gone; it never gains any.")
        gone = collections.Counter()
    if new:
        rows = []
        for key in sorted(new):
            for line in where[key][-new[key]:]:
                rows.append(f"  {key[0]}:{line}  in {key[1]}\n      {key[2]}")
        problems.append(
            f"{sum(new.values())} sleeps of a second or more in tests that say no `{WAIT}`:\n"
            + "\n".join(rows)
            + f"""

A test that sleeps for a fixed time hopes the thing is done by then: on CI's four slow CPUs it
is often not. Wait for the condition itself, with a deadline long enough for CI:
    wait.until("the session to be stopped", 60_000, {{ => stopped(s) }})?
(pkg/wait; add `Dep {{ name: "wait", caps: [.Clock] }}` to the package's test_deps). If the
sleep is the point (an idle time that must pass, a load that must run for a while) or nothing
marks the moment, say why at the place:
    sleep_ms(3_000) {WAIT} the idle stop counts three seconds of no output; there is no event for it"""
        )
    if gone:
        rows = "\n".join("  " + "  ".join(k) for k in sorted(gone.elements()))
        problems.append(f"{sum(gone.values())} sleeps in {WAITS_BASELINE.relative_to(ROOT)} are gone. Take them out of it:\n  {ME} waits --update\n{rows}")
    if problems:
        raise Gate("waits:\n" + "\n\n".join(problems))
    say(f"waits: no new long sleep without a reason; {sum(base.values())} left in the baseline, {marked} with `{WAIT}`.")


# --- kills -----------------------------------------------------------------------------------

KILL = "kill:"
# Where tests and the scripts they run live: apps, packages, the tooling and the browser suite.
KILL_TOPS = ("apps", "pkg", "tooling", "web/e2e")
KILL_SCRIPTS = (".sh", ".py", ".ts", ".mjs")
# The one way to kill in tests; and the gates and their tests, whose strings name what this
# refuses, and whose own kill is of the run they hold (`os.killpg(p.pid, ...)`).
KILL_SKIP = ("pkg/testkill/", "tooling/gates/gates.py", "tooling/gates/test_gates.py")
# Every way a test can send a signal: Blood's calls, a shell's `kill` of anything but `-0`,
# Python's and Node's.
KILL_SIGNAL = re.compile(
    r"Process\.kill\(|Sys\.kill\(|pidfd_kill\(|\bkill_pid\(|"
    r"\bp?kill(all)?\s+(?!-0\b)(-[A-Za-z0-9]+\s+|--\s+)*[-\"'$\d{]|\bpkill\b|\bkillall\b|"
    r"\bos\.kill(pg)?\(|\bprocess\.kill\("
)
# What a test may signal without a reason: through testkill, or a child it holds, named in the
# call itself.
KILL_OWN = re.compile(r"testkill\.|(Process\.kill|Sys\.kill)\(\s*[A-Za-z_][A-Za-z_0-9.]*\.pid\(\)")
# Where a parent's pid comes from: a process's stat (its field 4), or a shell's PPID.
KILL_PARENT = re.compile(r"/proc/[^\s\"']*/stat\b|\bPPID\b|\bppid\b|\bgetppid\b")


def kill_files():
    for top in KILL_TOPS:
        base = ROOT / top
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            rel = path.relative_to(ROOT).as_posix()
            if not path.is_file() or "node_modules" in rel or "/.blood/" in rel or "/vendor/" in rel or rel.startswith(KILL_SKIP):
                continue
            # A Blood file is a test's when it is a test file; every script here is run by one.
            if rel.endswith("_tests.blood") or rel.endswith(KILL_SCRIPTS):
                yield rel


def kill_reason(rel, line):
    """The reason a `kill:` comment gives for line `line` of `rel` (in `//` or `#` comments), at
    the end of the line or in the comment lines right above it; None when there is none."""
    lines = source_lines(rel)
    i = line - 1
    if KILL in lines[i]:
        return lines[i].split(KILL, 1)[1].strip()
    i -= 1
    while i >= 0 and lines[i].lstrip().startswith(("//", "#")):
        if KILL in lines[i]:
            return lines[i].split(KILL, 1)[1].strip()
        i -= 1
    return None


def kills():
    """In a test, every signal goes through `pkg/testkill`, or to a child the test holds, named in
    the call (`Process.kill(child.pid().to_u64(), 9)`), or is `kill -0`. Every other one, and
    every read of where a parent's pid comes from, says why with `kill:`."""
    found = []
    marked = 0
    for rel in kill_files():
        for i, text in enumerate(source_lines(rel), 1):
            if text.lstrip().startswith(("//", "#")):
                continue
            what = None
            if KILL_SIGNAL.search(text) and not KILL_OWN.search(text):
                what = "a signal not through testkill, nor to a child the test holds"
            elif KILL_PARENT.search(text):
                what = "where a parent's pid comes from (/proc/<pid>/stat, PPID)"
            if what is None:
                continue
            why = kill_reason(rel, i)
            if why:
                marked += 1
            elif why == "":
                found.append(f"  {rel}:{i}: `{KILL}` says nothing: say why it may stay")
            else:
                found.append(f"  {rel}:{i}: {what}\n      {norm(text)}")
    if found:
        raise Gate(
            f"kills: {len(found)} signals or parent pids that are not a test's own:\n" + "\n".join(found) + f"""

A pid a test read and did not check may be another test's process or anyone's, and a parent's
pid is init or `systemd --user` once the child is an orphan: killing that ends a person's whole
desktop session. Kill through `pkg/testkill`, which reads what the process is and signals it
through a pidfd only when it is the program named, in the test's own directory, or the one that
started then:
    testkill.kill(pid, testkill.Its {{ programs: [bin], dir: rig_dir }}, 9)
    testkill.pids_of(testkill.Its {{ programs: ["mend-egress"], dir: state }})
or a child the test holds, by its handle: `std.sys.Process.kill(child.pid().to_u64(), 9)`.
A keeper writes its own pid beside its exit file (`<exit>.keeper`); read it there. A line that
must stay (inside a container or a microVM, whose pids are its own; a script's own `$!`) says why:
    {KILL} inside the workspace, whose pids are its own""")
    say(f"kills: every signal in tests is through testkill, to a held child, or says why; {marked} with `{KILL}`.")


# --- binaries --------------------------------------------------------------------------------

# The first bytes of a compiled program: ELF, Mach-O (32 and 64 bits, either order) and a fat
# Mach-O.
BINARY_MAGIC = (b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe")
# No tracked file is bigger than this unless it is on BIG_ALLOWED, by its path and a reason.
BIG_BYTES = 2 * 1024 * 1024
BIG_ALLOWED = {}


def tracked():
    """The paths git tracks in ROOT, the index's included: a file staged is a file committed next."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    try:
        got = subprocess.run(["git", "-C", str(ROOT), "ls-files", "-z"], env=env, capture_output=True)
    except OSError as e:
        raise Gate(f"binaries: this check needs git, to list what is tracked: {e}")
    if got.returncode != 0:
        said = (got.stderr.decode("utf-8", "replace").strip().splitlines() or ["git said nothing"])[0]
        raise Gate(f"binaries: this check needs a git checkout, to list what is tracked; {ROOT} is not one ({said}). Run it in a clone.")
    return [p.decode("utf-8", "surrogateescape") for p in got.stdout.split(b"\0") if p]


def binaries():
    """No tracked file is a compiled program, and none is over BIG_BYTES unless BIG_ALLOWED names
    it: the repository is public, and a program built here (`blood build` writes one beside its
    package) has no place in its history."""
    found = []
    for rel in tracked():
        p = ROOT / rel
        if p.is_symlink() or not p.is_file():
            continue
        with open(p, "rb") as f:
            head = f.read(4)
        size = p.stat().st_size
        if head.startswith(BINARY_MAGIC):
            found.append(f"  {rel}: a compiled program ({size} bytes)")
        elif size > BIG_BYTES and rel not in BIG_ALLOWED:
            found.append(f"  {rel}: {size} bytes, over {BIG_BYTES}")
    if found:
        raise Gate(
            f"binaries: {len(found)} tracked files that are programs or too big:\n" + "\n".join(found) + """

Take each out of the index and out of the commit that added it (amend it, or drop the file from
that commit), then keep it out: `git rm --cached PATH`, and a line in `.gitignore`. A program is
built in CI, never committed; build one with `-o out/NAME`, which is ignored. A big file that must
be in the tree goes on BIG_ALLOWED in tooling/gates/gates.py, with the reason.""")
    say(f"binaries: no tracked file is a program or over {BIG_BYTES} bytes.")
# --- starts ----------------------------------------------------------------------------------

# A test file that starts a process or a container itself names where the switch is checked
# (`pkg/testkill`, MEND_TEST_MAY_KILL): `may_not`, or an entry or starter that checks it.
START = re.compile(r"spawn_io\(|\.abort\(\)|\bdocker run\b|docker\}' run|\"run\", \"-d\"")
START_GUARDS = ("may_not", "needs_server(", "needs_node(", "needs_lab(", "needs_site(", "needs_binaries(", "needs_node_kit(",
                "needs_cli(", "needs_bin(", "docker_kit(", "kit(", "net_kit(", "net_kit_of(", "guest_bin(", "tools_bin(", "tools()", "saving(", "start_bg(",
                "start_server(", "start_server_env(")
# The server's sources, and the one file of them that may take the store's test database straight.
SERVER_SRC = "apps/mend-server/src/"
SERVER_DB_GUARD = "apps/mend-server/src/harness_tests.blood"
SERVER_DB_DIRECT = re.compile(r"\bstore\.(test_database_url|database_unset)\(")
# Test files that hold one child of their own and end it by its handle: no server, node or
# container, and nothing that outlives the test. They need no switch.
START_OWN = {
    "apps/mend-node/src/signals_tests.blood": "one child of its own, each signal sent by its handle",
    "pkg/objstore/src/hostile_tests.blood": "aborts a task of its own, not a process",
    "pkg/runtime/docker/src/dial_tests.blood": "one child of its own, a stand-in for the socket, ended by its handle",
    "pkg/runtime/src/channel_tests.blood": "one child of its own, a pipe's other end, ended by its handle",
}


def starts():
    """A test file that starts a process or a container names where the switch is checked."""
    found = []
    for rel in kill_files():
        if not rel.endswith("_tests.blood") or rel in START_OWN:
            continue
        text = "\n".join(source_lines(rel))
        if START.search(text) and not any(g in text for g in START_GUARDS):
            line = next(i for i, t in enumerate(source_lines(rel), 1) if START.search(t))
            found.append(f"  {rel}:{line}: starts a process with no switch checked\n      {norm(source_lines(rel)[line - 1])}")
    # The server's db tests take the test database through its own guard (`server_database_url`
    # in harness_tests.blood), which holds them to the switch too: never the store's helpers
    # straight, which any run may use.
    db_found = []
    for rel in kill_files():
        if not rel.startswith(SERVER_SRC) or rel == SERVER_DB_GUARD or not rel.endswith(".blood"):
            continue
        for i, t in enumerate(source_lines(rel), 1):
            if SERVER_DB_DIRECT.search(t):
                db_found.append(f"  {rel}:{i}: the store's test database, past the server's guard\n      {norm(t)}")
    if db_found:
        raise Gate(f"starts: {len(db_found)} lines of the server take the test database past its guard:\n" + "\n".join(db_found) + """

A db test of the server's takes its database as `server_database_url(name)`, and asserts
`server_database_unset()` when it gets none (apps/mend-server/src/harness_tests.blood): they
skip it, in words, in a run without MEND_TEST_MAY_KILL=1, as the server's rigs do. The store's
own helpers (`store.test_database_url`, `store.database_unset`) are for its own tests, which may
run anywhere.""")
    if found:
        raise Gate(f"starts: {len(found)} test files start processes a bare `blood test` would run:\n" + "\n".join(found) + """

A test that starts a server, a node, a container or any process that may outlive it runs only
when its run has MEND_TEST_MAY_KILL=1 (CI sets it; `gates.py run SUITE` sets it for that suite).
Start it through a rig or kit that checks it (`needs_server`, `needs_node`, `docker_kit`,
`start_bg`, ...), or check it at the test's start:
    let barred = testkill.may_not_here()
    if !barred.is_empty() {
        std.test.skip(barred)
        return
    }
A test that holds one child of its own and ends it by its handle goes on START_OWN in
tooling/gates/gates.py, with the reason.""")
    say(f"starts: every test file that starts a process checks the switch, or holds one child of its own ({len(START_OWN)}); the server's db tests take their database through its guard.")


# --- ports -----------------------------------------------------------------------------------

PORT = "port:"
# The kernel gives outgoing connections ports from 32768 up (`ip_local_port_range`), so a fixed
# port there can be held by any connection a moment before a job binds it.
EPHEMERAL = 32768
PORT_RE = re.compile(r"(?:(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):|--port[= ]|\s-p\s+(?:127\.0\.0\.1:)?|PORT=|s3-standin\.sh\s+\S+\s+)(\d{4,5})\b")


def port_files():
    for p in sorted((ROOT / ".github" / "workflows").glob("*.yml")):
        yield p.relative_to(ROOT).as_posix()
    for p in sorted((ROOT / "tooling").rglob("*")):
        rel = p.relative_to(ROOT).as_posix()
        if p.is_file() and rel.endswith((".sh", ".py", ".yml")) and not rel.startswith("tooling/gates/"):
            yield rel


def ports():
    """No fixed listening port at or above 32768 in the workflow or the tooling, unless the line
    says why with `port:`."""
    found = []
    for rel in port_files():
        for i, text in enumerate(source_lines(rel), 1):
            if text.lstrip().startswith("#"):
                continue
            for m in PORT_RE.finditer(text):
                if int(m.group(1)) < EPHEMERAL:
                    continue
                lines = source_lines(rel)
                why = PORT in text or (i > 1 and PORT in lines[i - 2] and lines[i - 2].lstrip().startswith("#"))
                if not why:
                    found.append(f"  {rel}:{i}: port {m.group(1)}\n      {norm(text)}")
    if found:
        raise Gate(f"ports: {len(found)} fixed ports at or above {EPHEMERAL}:\n" + "\n".join(found) + f"""

The kernel gives outgoing connections ports from {EPHEMERAL} up, so a job that binds one there
fails now and then with "address already in use" (a pull, a probe, anything held it a moment
before). Use one below {EPHEMERAL} that nothing else here uses, or 0 and read the one given. One that
must stay says why on the line above: `# {PORT} ...`.""")
    say(f"ports: no fixed port at or above {EPHEMERAL} in the workflow or the tooling.")


# --- workflow ---------------------------------------------------------------------------------


def workflow_jobs(text):
    """The jobs of a workflow, in order, with the `needs` and `if` of each, read from its layout:
    jobs are the keys indented by two spaces under `jobs:`."""
    jobs = {}
    in_jobs = False
    current = None
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if re.match(r"^\S", line):
            in_jobs = False
            continue
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            current = m.group(1)
            jobs[current] = {"needs": None, "if": None, "name": None}
            continue
        if current is None:
            continue
        m = re.match(r"^    needs:\s*\[([^\]]*)\]\s*$", line)
        if m:
            jobs[current]["needs"] = [n.strip() for n in m.group(1).split(",") if n.strip()]
            continue
        if re.match(r"^    needs:\s*$", line):
            needs = []
            j = i + 1
            while j < len(lines) and re.match(r"^      - ", lines[j]):
                needs.append(lines[j].strip()[2:].strip())
                j += 1
            jobs[current]["needs"] = needs
            continue
        m = re.match(r"^    if:\s*(.+?)\s*$", line)
        if m:
            jobs[current]["if"] = m.group(1)
        m = re.match(r"^    name:\s*(.+?)\s*$", line)
        if m:
            jobs[current]["name"] = m.group(1)
    return jobs


def workflow(text=None):
    text = WORKFLOW.read_text(encoding="utf-8") if text is None else text
    jobs = workflow_jobs(text)
    check = jobs.get("check")
    problems = []
    if check is None or check["name"] != "Check":
        problems.append("there is no job `check` named `Check`, the one job a merge waits for.")
    else:
        want = sorted(j for j in jobs if j != "check")
        have = sorted(check["needs"] or [])
        if want != have:
            missing = sorted(set(want) - set(have))
            extra = sorted(set(have) - set(want))
            problems.append(
                "the Check job must need every other job, so that a merge waits for all of them.\n"
                + (f"  add to its needs: {', '.join(missing)}\n" if missing else "")
                + (f"  take out of its needs: {', '.join(extra)}\n" if extra else "")
            )
        if check["if"] != "always()":
            problems.append("the Check job must run `if: always()`: a job it needs that failed or was skipped must turn it red, not skip it.")
        if "toJSON(needs)" not in text:
            problems.append("the Check job must read `toJSON(needs)` and fail unless each result is success.")
    if problems:
        raise Gate("workflow:\n" + "\n".join(problems))
    say(f"workflow: Check needs all {len(jobs) - 1} other jobs.")


def needs_ok(needs_json):
    """What the Check job decides from `toJSON(needs)`: every job it needs succeeded."""
    needs = json.loads(needs_json)
    if not needs:
        raise Gate("Check: it needs no job, so it proves nothing.")
    bad = []
    for job, v in sorted(needs.items()):
        result = v.get("result")
        say(f"  {job}: {result}")
        if result != "success":
            bad.append(f"{job} ({result})")
    if bad:
        raise Gate("Check: not every job succeeded: " + ", ".join(bad) + ". A skipped or cancelled job proves nothing either.")
    say(f"Check: all {len(needs)} jobs succeeded.")


# --- suites -----------------------------------------------------------------------------------


def suites():
    data = json.loads(SUITES.read_text(encoding="utf-8"))
    for name, s in data.items():
        if not re.match(r"^[a-z0-9-]+$", name) or not isinstance(s.get("args"), list) or not s.get("why") or not set(s) <= {"why", "args", "show", "split"} or not isinstance(s.get("split", False), bool):
            raise Gate(f"{SUITES.relative_to(ROOT)}: suite {name!r} needs a lower-case name, `args` and `why`, and may have `show`, a pattern for lines of its tests' output to print, and `split`, true for a list for each package.")
    return data


def list_path(name):
    return LISTS / f"{name}.txt"


def is_split(s):
    """Whether suite `s` keeps one list for each package (`suites/<suite>/<package>.txt`), so two PRs
    that add tests to different packages never meet in one file."""
    return bool(s.get("split"))


def package_of(path):
    """The package a test's file is in: its path up to `src/`, such as `apps/mend-server`."""
    parts = Path(path).parts
    if "src" in parts:
        return "/".join(parts[: parts.index("src")])
    return str(Path(path).parent)


def package_path(name, pkg):
    return LISTS / name / f"{pkg}.txt"


def read_list(p):
    return [l for l in p.read_text(encoding="utf-8").splitlines() if l and not l.startswith("#")]


def committed_split(name):
    """A split suite's committed lists, by package; {} when it has none."""
    d = LISTS / name
    if not d.is_dir():
        return {}
    return {str(p.relative_to(d).with_suffix("")): read_list(p) for p in sorted(d.rglob("*.txt"))}


def committed_list(name):
    """A suite's whole list: for a split one, every package's file together."""
    if is_split(suites().get(name, {})):
        per = committed_split(name)
        if not per:
            return None
        return sorted(t for names in per.values() for t in names)
    p = list_path(name)
    if not p.exists():
        return None
    return read_list(p)


def selected(name, args):
    """The names `blood test --list` selects for a suite: what it would run."""
    return sorted(n for n, _ in selected_paths(name, args))


def selected_paths(name, args):
    """What `blood test --list` selects for a suite, each name with its file. `--timeout` changes
    how a test runs, not which, and `--list` refuses it."""
    pick = []
    skip = False
    for a in args:
        if skip:
            skip = False
        elif a == "--timeout":
            skip = True
        elif not a.startswith("--timeout="):
            pick.append(a)
    r = subprocess.run(["blood", *blood_flags(), "--json", "test", "--list", *pick], cwd=ROOT, capture_output=True, text=True)
    try:
        data = json.loads(r.stdout)
    except json.JSONDecodeError:
        raise Gate(f"suite {name}: `blood --json test --list {' '.join(args)}` gave no JSON (exit {r.returncode}):\n{r.stdout[-2000:]}{r.stderr[-2000:]}")
    if data.get("ok") is False or "choices" not in data:
        raise Gate(f"suite {name}: `blood --json test --list {' '.join(pick)}` refused it: {json.dumps(data)[:2000]}")
    if data.get("refusals") or data.get("refused"):
        raise Gate(f"suite {name}: blood refused part of it: {json.dumps(data.get('refusals'))[:2000]}")
    return sorted((c["name"], c.get("path", "")) for c in data.get("choices", []))


def header(name, s, pkg=""):
    of = f" of {pkg} that" if pkg else ""
    return f"# The tests{of} suite `{name}` runs: {s['why']}\n# Written by `gates.py lists --update {name}`; read by `gates.py run {name}`.\n"


def split_lists(name, s, got, update):
    """A split suite's lists, one file per package: written, or checked. A package's file names
    exactly what blood selects there; a file of a package with no test in it is stale."""
    by_pkg = collections.defaultdict(list)
    for n, path in got:
        by_pkg[package_of(path)].append(n)
    have = committed_split(name)
    if update:
        for pkg, names in sorted(by_pkg.items()):
            p = package_path(name, pkg)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(header(name, s, pkg) + "\n".join(sorted(names)) + "\n", encoding="utf-8")
        for pkg in sorted(set(have) - set(by_pkg)):
            package_path(name, pkg).unlink()
        if list_path(name).exists():
            list_path(name).unlink()
        return []
    problems = []
    if list_path(name).exists():
        problems.append(f"{list_path(name).relative_to(ROOT)}: suite {name} keeps a list for each package in {(LISTS / name).relative_to(ROOT)}/: remove it, or run `{ME} lists --update {name}`.")
    if not have:
        return problems + [f"suite {name} has no lists: run `{ME} lists --update {name}` and commit {(LISTS / name).relative_to(ROOT)}/."]
    for pkg in sorted(set(have) - set(by_pkg)):
        problems.append(
            f"{package_path(name, pkg).relative_to(ROOT)} is stale: suite {name} selects no test in {pkg}, and its list names {len(have[pkg])}:\n"
            + "\n".join(f"    {t}" for t in have[pkg])
            + f"\n  A test that vanished proves nothing. If they went on purpose, run `{ME} lists --update {name}` and say so in the PR."
        )
    for pkg in sorted(by_pkg):
        problems.extend(list_diff(name, have.get(pkg, []), sorted(by_pkg[pkg]), "selects", package_path(name, pkg)))
    return problems


def lists(names=None, update=False):
    all_suites = suites()
    problems = []
    LISTS.mkdir(exist_ok=True)
    for name in names or sorted(all_suites):
        if name not in all_suites:
            raise Gate(f"no suite {name!r} in {SUITES.relative_to(ROOT)}")
        if is_split(all_suites[name]):
            got_paths = selected_paths(name, all_suites[name]["args"])
            if not got_paths:
                problems.append(f"suite {name} selects no test at all: its args are wrong, or its tests are gone.")
                continue
            problems.extend(split_lists(name, all_suites[name], got_paths, update))
            continue
        got = selected(name, all_suites[name]["args"])
        if not got:
            problems.append(f"suite {name} selects no test at all: its args are wrong, or its tests are gone.")
            continue
        if update:
            list_path(name).write_text(header(name, all_suites[name]) + "\n".join(got) + "\n", encoding="utf-8")
            continue
        want = committed_list(name)
        if want is None:
            problems.append(f"suite {name} has no list: run `{ME} lists --update {name}` and commit {list_path(name).relative_to(ROOT)}.")
            continue
        problems.extend(list_diff(name, want, got, "selects"))
    for p in sorted(LISTS.glob("*.txt")):
        if p.stem not in all_suites:
            problems.append(f"{p.relative_to(ROOT)} is the list of no suite: remove it.")
    for d in sorted(x for x in LISTS.iterdir() if x.is_dir()):
        if d.name not in all_suites or not is_split(all_suites[d.name]):
            problems.append(f"{d.relative_to(ROOT)}/ holds the lists of no split suite: remove it, or mark suite {d.name} `\"split\": true` in {SUITES.relative_to(ROOT)}.")
    if problems:
        raise Gate("lists:\n" + "\n".join(problems))
    say(f"lists: {'wrote' if update else 'every suite selects what its list says, for'} {len(names or all_suites)} suites.")


def list_diff(name, want, got, verb, path=None):
    out = []
    missing = sorted(set(want) - set(got))
    extra = sorted(set(got) - set(want))
    path = (path or list_path(name)).relative_to(ROOT)
    if missing:
        out.append(
            f"suite {name} no longer {verb} {len(missing)} tests on its list ({path}):\n"
            + "\n".join(f"    {t}" for t in missing)
            + "\n  A test that vanished proves nothing. If you renamed, retagged or removed it on purpose,"
            f"\n  run `{ME} lists --update {name}` and say so in the PR; if not, find out why it is not selected."
        )
    if extra:
        out.append(
            f"suite {name} {verb} {len(extra)} tests its list ({path}) does not name:\n"
            + "\n".join(f"    {t}" for t in extra)
            + f"\n  A new test is good: run `{ME} lists --update {name}` and commit the list. If it should not"
            "\n  run here, give it the tag that keeps it out (see tooling/gates/suites.json)."
        )
    return out


# Blood's limit for a test with no `@timeout` of its own, and `blood test`'s default.
DEFAULT_TEST_MS = 30_000
TIMEOUT_RE = re.compile(r"@timeout\(\s*ms:\s*([0-9_]+)\s*\)")
TEST_RE = re.compile(r'^\s*test\s+"((?:[^"\\]|\\.)*)"')
NAMESPACE_RE = re.compile(r"^namespace\s+([A-Za-z0-9_.]+)")


def own_limits():
    """Each test's own limit, in ms, by the name blood gives it: `namespace.title`, from the
    `@timeout` above its `test` line."""
    out = {}
    for rel in blood_files("*_tests.blood"):
        ns = ""
        pending = None
        for line in source_lines(rel):
            m = NAMESPACE_RE.match(line)
            if m and not ns:
                ns = m.group(1)
            m = TIMEOUT_RE.search(line)
            if m and line.lstrip().startswith("@"):
                pending = int(m.group(1).replace("_", ""))
            m = TEST_RE.match(line)
            if m:
                out[f"{ns}.{m.group(1)}"] = pending if pending is not None else DEFAULT_TEST_MS
                pending = None
            elif pending is not None and not line.lstrip().startswith("@") and line.strip():
                pending = None
    return out


def capped(want, test_timeout):
    """`--timeout NAME=SEC` for each test whose own limit is longer than `test_timeout` seconds:
    blood ends such a test at that time and names it, where the step's own limit could not."""
    limits = own_limits()
    args = []
    for n in want:
        if limits.get(n, DEFAULT_TEST_MS) > test_timeout * 1000:
            args += ["--timeout", f"{n}={test_timeout}"]
    return args


# The switch that lets a test run start and signal processes (`pkg/testkill`, `MAY_KILL`). `run`
# sets it for the suite it is named; a bare `blood test` never has it, so a slip that runs the whole
# workspace starts and signals nothing, and each test that would is skipped, saying why.
MAY_KILL = "MEND_TEST_MAY_KILL"


def run_env(base=None):
    """The environment `run` gives `blood test`: this one, with no verdict cache and the switch on."""
    return dict(os.environ if base is None else base, BLOOD_NO_VERDICT_CACHE="1", **{MAY_KILL: "1"})


def run(name, label=None, timeout=None, test_timeout=None):
    all_suites = suites()
    if name not in all_suites:
        raise Gate(f"no suite {name!r} in {SUITES.relative_to(ROOT)}")
    s = all_suites[name]
    label = label or name
    want = committed_list(name)
    if want is None:
        raise Gate(f"suite {name} has no list: run `{ME} lists --update {name}` and commit it.")
    out_dir = ROOT / "out"
    out_dir.mkdir(exist_ok=True)
    json_path = out_dir / f"{label}.json"
    cmd = ["blood", *blood_flags(), "--json", "test", "--show-output", *s["args"]]
    caps = capped(want, test_timeout) if test_timeout else []
    env = run_env()
    say(f"suite {label}: {' '.join(cmd)}" + (f" (and {len(caps) // 2} tests held to {test_timeout} s each)" if caps else ""))
    cmd += caps
    say(f"  {len(want)} tests on its list; their results come at the end, from blood's JSON.")
    started = time.monotonic()
    with open(json_path, "w", encoding="utf-8") as out, open(out_dir / f"{label}.stderr", "w", encoding="utf-8") as err:
        p = subprocess.Popen(cmd, cwd=ROOT, stdout=out, stderr=err, env=env, start_new_session=True)
        try:
            code = p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            # blood goes on after SIGINT until its tests end; SIGTERM ends it at once, saying nothing.
            os.killpg(p.pid, signal.SIGTERM)
            try:
                p.wait(timeout=60)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
            raise Gate(
                f"suite {label}: blood was ended after {timeout} s, the step's limit for the whole run. blood says"
                " nothing when it is ended, so which test was running is not known here. Give the step"
                " `--test-timeout SEC` below its limit: blood then ends a test that runs longer itself, and names it."
            )
    secs = time.monotonic() - started
    stderr_tail = (out_dir / f"{label}.stderr").read_text(encoding="utf-8", errors="replace")[-4000:]
    try:
        data = json.loads(json_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        raise Gate(f"suite {label}: blood gave no JSON (exit {code}) after {secs:.0f} s:\n{stderr_tail}")
    # What a suite asks to show of its tests' output, such as the numbers they measured: said
    # before the verdict, so a number is read even when another test of the suite fails.
    for line in shown(s, data):
        say(f"  {line}")
    report = judge(name, label, data, want)
    say(report)
    say(f"  {secs:.0f} s; the JSON is {json_path.relative_to(ROOT)}.")


def shown(s, data):
    """The lines of its tests' output a suite asks to show (`show`), from every test that ran,
    passed or not."""
    if not s.get("show"):
        return []
    show = re.compile(s["show"])
    lines = []
    for c in data.get("choices") or []:
        o = c.get("observation") or {}
        for line in ((o.get("stdout") or "") + (o.get("stderr") or "")).splitlines():
            if show.search(line):
                lines.append(line)
    return lines


def judge(name, label, data, want):
    """What a suite's JSON says, against its committed list: every test on it ran, ran here and
    passed, and nothing else ran. Raises Gate with all that is wrong."""
    problems = []
    choices = data.get("choices") or []
    for key in ("exclusions", "refusals"):
        if data.get(key):
            problems.append(f"blood's {key}: {json.dumps(data[key])[:3000]}")
    for key in ("skipped", "refused", "omitted", "cached", "failed"):
        if data.get(key):
            problems.append(f"{data[key]} tests {key}.")
    ran = []
    for c in choices:
        n = c.get("name", "?")
        o = c.get("observation") or {}
        text = (o.get("stdout") or "") + (o.get("stderr") or "")
        if c.get("refusal"):
            problems.append(f"refused: {n}\n    {c['refusal'][:2000]}")
            continue
        if c.get("cached"):
            problems.append(f"cached, not run: {n} (a cached verdict may be that of a run that proved nothing)")
            continue
        if o.get("stop") != "Complete":
            what = "failed" if o.get("stop") == "Failed" else f"did not complete ({o.get('stop')})"
            problems.append(
                f"{what}: {n}\n" + indent((o.get("detail") or "")[:3000]) + indent(text[-3000:])
                + f"\n    rerun: {o.get('rerun') or 'blood test ' + repr(n)}"
            )
            continue
        if "SKIPPED" in text:
            line = next((l for l in text.splitlines() if "SKIPPED" in l), "")
            problems.append(f"skipped itself, which proves nothing: {n}\n    {line.strip()[:300]}")
            continue
        ran.append(n)
    if not data.get("ok") or data.get("exit_code") not in (0, None):
        if not problems:
            problems.append(f"blood says ok={data.get('ok')} exit_code={data.get('exit_code')}.")
    got = sorted(c.get("name", "?") for c in choices)
    if len(set(got)) != len(got):
        dup = [n for n, k in collections.Counter(got).items() if k > 1]
        problems.append(f"ran more than once: {dup}")
    problems.extend(list_diff(name, want, got, "ran"))
    if problems:
        raise Gate(f"suite {label}:\n" + "\n".join(problems))
    return f"suite {label}: all {len(ran)} tests on its list ran here and passed; none skipped, refused, cached, missing or unexpected."


def revision_text(doc):
    """`pkg/api/src/revision.blood` for document `doc`: its SHA-256, which a console's build names."""
    import hashlib
    return (
        "namespace api\n\n"
        "// Written by `gates.py api --update` from `mend-server api-doc`; do not edit. The SHA-256 of\n"
        "// docs/api/openapi.json, the document a console's build was made from names it.\n"
        f'pub const API_REVISION: str = "{hashlib.sha256(doc).hexdigest()}"\n'
    ).encode("utf-8")


def api_doc(server, update=False):
    """The API document `server api-doc` writes is the one committed, byte for byte, and
    `api.API_REVISION` is its SHA-256."""
    path = ROOT / "docs" / "api" / "openapi.json"
    rev = ROOT / "pkg" / "api" / "src" / "revision.blood"
    r = subprocess.run([str(server), "api-doc"], capture_output=True)
    if r.returncode != 0:
        raise Gate(f"api: `{server} api-doc` failed:\n" + indent(r.stderr.decode("utf-8", "replace")))
    want = r.stdout
    if update:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(want)
        rev.parent.mkdir(parents=True, exist_ok=True)
        rev.write_bytes(revision_text(want))
        say(f"api: wrote {path.relative_to(ROOT)} and {rev.relative_to(ROOT)}.")
        return
    have = path.read_bytes() if path.exists() else b""
    if have == want:
        if not rev.exists() or rev.read_bytes() != revision_text(want):
            raise Gate(f"api: {rev.relative_to(ROOT)} does not hold the document's SHA-256: run with --update, and commit it.")
        say(f"api: {path.relative_to(ROOT)} is the document the server writes, and {rev.name} its SHA-256.")
        return
    old = have.decode("utf-8", "replace").splitlines()
    new = want.decode("utf-8", "replace").splitlines()
    first = next((i for i in range(min(len(old), len(new))) if old[i] != new[i]), min(len(old), len(new)))
    raise Gate(
        f"api: {path.relative_to(ROOT)} is not the document the server writes: they part at line {first + 1}.\n"
        f"    committed: {old[first] if first < len(old) else '(the end)'}\n"
        f"    written:   {new[first] if first < len(new) else '(the end)'}\n"
        "A change to `pkg/api` changes the document: build the server and run\n"
        "`python3 -I tooling/gates/gates.py api --server PATH --update`, then commit it."
    )


def indent(text):
    return "\n".join("    " + l for l in text.splitlines())


def static():
    failed = []
    for step in (lint, purity, waits, kills, binaries, starts, ports, workflow, lists):
        try:
            step()
        except Gate as g:
            failed.append(str(g))
    if failed:
        raise Gate("\n\n".join(failed))


def main(argv):
    ap = argparse.ArgumentParser(prog="gates.py", description="The gates CI keeps mistakes out with.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("static")
    p = sub.add_parser("lint")
    p.add_argument("--update", action="store_true")
    p.add_argument("--from", dest="from_file")
    sub.add_parser("purity")
    p = sub.add_parser("waits")
    p.add_argument("--update", action="store_true")
    sub.add_parser("workflow")
    sub.add_parser("kills")
    sub.add_parser("ports")
    sub.add_parser("binaries")
    sub.add_parser("starts")
    p = sub.add_parser("needs")
    p.add_argument("needs_json", nargs="?")
    p = sub.add_parser("lists")
    p.add_argument("--update", action="store_true")
    p.add_argument("suite", nargs="*")
    p = sub.add_parser("run", help="run one suite as CI does; a bare `blood test` runs the whole workspace, even inside pkg/x")
    p.add_argument("suite")
    p.add_argument("--label")
    p.add_argument("--timeout", type=int, help="the whole run's limit, in seconds; a backstop that cannot name a test")
    p.add_argument("--test-timeout", type=int, help="no test runs longer than this, in seconds; blood names one that does")
    p = sub.add_parser("api", help="the committed API document is the one the server writes")
    p.add_argument("--server", required=True, help="a mend-server built from this tree")
    p.add_argument("--update", action="store_true")
    p = sub.add_parser("judge", help="check a suite's saved JSON against its list")
    p.add_argument("suite")
    p.add_argument("json_file")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "static":
            static()
        elif a.cmd == "lint":
            lint(a.from_file, a.update)
        elif a.cmd == "purity":
            purity()
        elif a.cmd == "waits":
            waits(a.update)
        elif a.cmd == "workflow":
            workflow()
        elif a.cmd == "kills":
            kills()
        elif a.cmd == "binaries":
            binaries()
        elif a.cmd == "starts":
            starts()
        elif a.cmd == "ports":
            ports()
        elif a.cmd == "needs":
            needs_ok(a.needs_json if a.needs_json is not None else os.environ.get("NEEDS", ""))
        elif a.cmd == "lists":
            lists(a.suite, a.update)
        elif a.cmd == "run":
            run(a.suite, a.label, a.timeout, a.test_timeout)
        elif a.cmd == "api":
            api_doc(a.server, a.update)
        elif a.cmd == "judge":
            want = committed_list(a.suite)
            if want is None:
                raise Gate(f"suite {a.suite} has no list")
            say(judge(a.suite, a.suite, json.loads(Path(a.json_file).read_text(encoding="utf-8")), want))
    except Gate as g:
        say(f"\n{g}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

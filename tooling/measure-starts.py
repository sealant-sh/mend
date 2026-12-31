"""The table of what a session's start costs, step by step, from what the start measure kept.

Reads DIR's `<runtime>-<case>-node.log` and `-server.log` (JSON records, MEND_LOG_FORMAT=json)
and `<runtime>-client.txt` (start_measure_tests.blood), and prints, for each step and each case,
the median and the worst in ms, and how many starts said it. Every start is in it: none dropped.

usage: python3 -I tooling/measure-starts.py DIR
"""
import glob
import json
import os
import re
import statistics
import sys

SPANS = ["start", "start.image", "start.runtime", "start.guest", "start.clone", "start.restore"]
RECORDS = ["start.agent", "start.ready", "turn.first_word"]
ROWS = (
    [("server: queued to node told", "turn.queued")]
    + [(f"node: {s}", s) for s in SPANS]
    + [(f"node: {r}", r) for r in RECORDS]
    + [("client: prompt to first word", "client.first"), ("client: prompt to settled", "client.settled")]
    + [("clone: waiting for git's bundle", "clone.bundle"), ("clone: its pieces put in the guest", "clone.put"), ("clone: git clone of the bundle in the guest", "clone.git")]
)


def records(path):
    out = []
    try:
        with open(path, errors="replace") as f:
            for line in f:
                line = line.strip()
                at = line.find("{")
                if at < 0:
                    continue
                try:
                    out.append(json.loads(line[at:]))
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def node_values(path):
    got = {k: [] for k in SPANS + RECORDS}
    skipped = {k: 0 for k in SPANS}
    failed = {k: 0 for k in SPANS}
    for r in records(path):
        kind, name, fields = r.get("kind"), r.get("msg", ""), r.get("fields") or {}
        if kind == "span_end" and r.get("target") == "node.start" and name in got:
            if fields.get("outcome") == "skipped":
                skipped[name] += 1
                continue
            if r.get("status") == "error":
                failed[name] += 1
            got[name].append(r.get("duration_ns", 0) / 1e6)
        elif kind == "event" and r.get("target") == "node.start" and fields.get("state") in RECORDS:
            got[fields["state"]].append(float(fields.get("duration_ms", 0)))
    return got, skipped, failed


SPLIT = re.compile(r"clone split: waited for git's bundle (\d+) ms, put (\d+) pieces \((\d+) bytes\) in the guest in (\d+) ms, git clone of the bundle in the guest (\d+) ms")


def split_values(path):
    """The measuring PR's split of a path's clone: bundle wait, pieces put, git's clone; and git's own times once."""
    got = {"clone.bundle": [], "clone.put": [], "clone.git": []}
    pieces, perf = "", ""
    for r in records(path):
        m = SPLIT.search(r.get("msg", ""))
        if m:
            got["clone.bundle"].append(float(m.group(1)))
            got["clone.put"].append(float(m.group(4)))
            got["clone.git"].append(float(m.group(5)))
            pieces = f"{m.group(2)} pieces, {int(m.group(3)) // 1048576} MiB"
        elif "clone split: git's own times:" in r.get("msg", "") and not perf:
            perf = r["msg"].split("git's own times:", 1)[1].strip()
    return got, pieces, perf


def server_values(path):
    seen, out = set(), []
    for r in records(path):
        fields = r.get("fields") or {}
        if r.get("kind") == "event" and fields.get("state") == "turn.queued":
            # The first turn of each session: the one its start was for.
            if fields.get("session_id") in seen:
                continue
            seen.add(fields.get("session_id"))
            out.append(float(fields.get("duration_ms", 0)))
    return out


def client_values(path, label):
    first, settled = [], []
    pat = re.compile(re.escape(label) + r" start \d+: .*first word (\d+) ms, to settled (\d+) ms")
    try:
        with open(path) as f:
            for line in f:
                m = pat.search(line)
                if m:
                    first.append(float(m.group(1)))
                    settled.append(float(m.group(2)))
    except OSError:
        pass
    return first, settled


def cell(vals):
    if not vals:
        return "-"
    return f"{statistics.median(vals):.0f} / {max(vals):.0f} ({len(vals)})"


def main():
    d = sys.argv[1]
    labels = sorted(os.path.basename(p)[: -len("-node.log")] for p in glob.glob(os.path.join(d, "*-node.log")))
    if not labels:
        print(f"no start measure's logs in {d}")
        return 1
    cols = {}
    notes = []
    for label in labels:
        runtime = label.split("-", 1)[0]
        got, skipped, failed = node_values(os.path.join(d, f"{label}-node.log"))
        got["turn.queued"] = server_values(os.path.join(d, f"{label}-server.log"))
        got["client.first"], got["client.settled"] = client_values(os.path.join(d, f"{runtime}-client.txt"), label)
        split, pieces, perf = split_values(os.path.join(d, f"{label}-node.log"))
        got.update(split)
        if pieces:
            notes.append(f"{label}: the bundle went in as {pieces}")
        if perf:
            notes.append(f"{label}: git's own times for one clone: {perf}")
        cols[label] = got
        for k in SPANS:
            if skipped[k]:
                notes.append(f"{label}: {k} skipped {skipped[k]} times")
            if failed[k]:
                notes.append(f"{label}: {k} failed {failed[k]} times (in the numbers)")
    print("ms: median / worst (starts that said it)\n")
    print("| step | " + " | ".join(labels) + " |")
    print("| :--- | " + " | ".join("---:" for _ in labels) + " |")
    for shown, key in ROWS:
        print(f"| {shown} | " + " | ".join(cell(cols[l].get(key, [])) for l in labels) + " |")
    for n in notes:
        print(f"\n{n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

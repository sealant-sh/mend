#!/usr/bin/env python3
"""Looks for planted secrets where no secret may be, for secrets_e2e_tests.blood.

The secrets are read from MARKERS (lines of NAME=VALUE, a file only this user reads), never from
this program's own arguments, which every process on the machine can read. What it reports names a
secret by its NAME and where it was found, never its value.

  secrets_scan.py MARKERS sample OUT STOP   every process's command line, every 50 ms, until the
                                            file STOP exists (or 600 s): each hit once, to OUT
  secrets_scan.py MARKERS grep PATH...      files (directories walked) holding any secret
  secrets_scan.py MARKERS readable PATH...  files (directories walked) others may read that hold one;
                                            a stand-in collector's got/, what it was sent, is skipped

It reads and never signals.
"""
import os
import stat
import sys
import time


def markers(path):
    out = []
    with open(path, "rb") as f:
        for line in f.read().splitlines():
            if b"=" in line:
                name, value = line.split(b"=", 1)
                if len(value) >= 8:
                    out.append((name.decode(), value))
    return out


def files(paths, skip_got=False):
    for p in paths:
        if os.path.isfile(p):
            yield p
        for root, dirs, names in os.walk(p):
            if skip_got and "got" in dirs:
                # What a stand-in collector received: its .head files hold the authorization
                # header it was sent, as a collector's do. The bodies are searched on their own.
                dirs.remove("got")
            for n in names:
                yield os.path.join(root, n)


def holds(path, ms):
    try:
        with open(path, "rb") as f:
            data = f.read(64 << 20)
    except OSError:
        return []
    return [name for name, value in ms if value in data]


def main():
    ms = markers(sys.argv[1])
    mode = sys.argv[2]
    if mode == "sample":
        out, stop = sys.argv[3], sys.argv[4]
        seen = set()
        until = time.time() + 600
        rounds = 0
        while not os.path.exists(stop) and time.time() < until:
            rounds += 1
            for pid in os.listdir("/proc"):
                if not pid.isdigit():
                    continue
                try:
                    with open("/proc/%s/cmdline" % pid, "rb") as f:
                        argv = f.read()
                except OSError:
                    continue
                for name, value in ms:
                    if value in argv:
                        prog = os.path.basename(argv.split(b"\0", 1)[0].decode("utf-8", "replace"))
                        key = (name, prog)
                        if key not in seen:
                            seen.add(key)
                            with open(out, "a") as f:
                                f.write("the command line of %s holds %s\n" % (prog, name))
            time.sleep(0.05)
        with open(out + ".rounds", "w") as f:
            f.write(str(rounds))
        return
    for p in files(sys.argv[3:], skip_got=(mode == "readable")):
        if p == sys.argv[1]:
            continue
        if mode == "readable":
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or not (st.st_mode & 0o044):
                continue
        for name in holds(p, ms):
            print("%s holds %s" % (p, name))


main()

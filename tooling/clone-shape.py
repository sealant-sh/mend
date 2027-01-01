"""A repository of a common shape, for measuring a clone (apps/mend-server/src/clone_measure_tests.blood).

Written on standard output as a `git fast-import` stream: 3000 text files of random words in 40
directories, 50 binary files of 1 MiB, then 3000 commits each changing five files a little. The
same every time (seeded). After `git repack -adf` it is about 83 MiB of pack, 3000 commits.

    python3 -I tooling/clone-shape.py | git -C REPO fast-import --quiet && git -C REPO repack -adfq
"""
import random, sys
FILES, BINS, COMMITS, EDITS = 3000, 50, 3000, 5
r = random.Random(7)
words = ["".join(r.choice("abcdefghijklmnopqrstuvwxyz_") for _ in range(r.randint(2, 10))) for _ in range(20000)]
out = sys.stdout.buffer
def line():
    return (" ".join(r.choice(words) for _ in range(r.randint(3, 12))) + "\n").encode()
def blob(data):
    out.write(b"data %d\n" % len(data)); out.write(data); out.write(b"\n")
files = {}
for i in range(FILES):
    files["src/m%02d/f%04d.txt" % (i % 40, i)] = [line() for _ in range(r.randint(100, 500))]
t = 1700000000
def commit(n, changes, first):
    global t
    t += 600
    out.write(b"commit refs/heads/main\nauthor t <t@e> %d +0000\ncommitter t <t@e> %d +0000\n" % (t, t))
    blob(b"change %d\n" % n)
    for path, data in changes:
        out.write(b"M 100644 inline %s\n" % path.encode()); blob(data)
    out.write(b"\n")
commit(0, [(p, b"".join(ls)) for p, ls in files.items()] + [("assets/b%02d.bin" % i, r.randbytes(1 << 20)) for i in range(BINS)], True)
names = list(files)
for n in range(1, COMMITS):
    ch = []
    for p in r.sample(names, EDITS):
        ls = files[p]
        for _ in range(r.randint(1, 6)):
            k = r.randrange(len(ls))
            if r.random() < 0.5: ls[k] = line()
            else: ls.insert(k, line())
        ch.append((p, b"".join(ls)))
    commit(n, ch, False)

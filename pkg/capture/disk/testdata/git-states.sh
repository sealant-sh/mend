#!/bin/sh
# Makes repositories in every state docs/blood-capture.md names, under $1, with a scratch
# directory $2 outside it for their upstreams. Needs git 2.45 or newer (reftable) and git-lfs on
# PATH. Every git runs with a config of the scratch directory's own, never the user's.
set -eu
root=$1
scratch=$2
export HOME="$scratch/home"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$scratch/gitconfig"
mkdir -p "$HOME" "$root"
cat > "$GIT_CONFIG_GLOBAL" <<EOF
[user]
	name = Test
	email = test@example.invalid
[init]
	defaultBranch = main
[protocol "file"]
	allow = always
[gc]
	auto = 0
[maintenance]
	auto = false
[advice]
	detachedHead = false
[commit]
	gpgsign = false
EOF
export GIT_AUTHOR_DATE='2024-01-01T00:00:00Z' GIT_COMMITTER_DATE='2024-01-01T00:00:00Z'

commits() {
	# $1: repo, $2: how many, $3: file
	for i in $(seq "$2"); do
		printf '%s line %s\n' "$3" "$i" >> "$1/$3"
		git -C "$1" add "$3"
		git -C "$1" commit -q -m "$3 $i"
	done
}

conflict() {
	# Two branches that both change f: main and side.
	git init -q "$1"
	printf 'base\n' > "$1/f"
	git -C "$1" add f
	git -C "$1" commit -q -m base
	git -C "$1" checkout -q -b side
	printf 'side\n' > "$1/f"
	git -C "$1" commit -q -am side
	printf 'more side\n' > "$1/g"
	git -C "$1" add g
	git -C "$1" commit -q -m 'side g'
	git -C "$1" checkout -q main
	printf 'main\n' > "$1/f"
	git -C "$1" commit -q -am main
}

# Plain history: branches, an annotated tag, packed and loose refs, a stash, a dirty tree, an
# untracked and an ignored file, a symbolic ref, a ref whose name is not UTF-8, CRLF bytes.
r=$root/plain
git init -q "$r"
commits "$r" 3 a.txt
git -C "$r" tag -a v1 -m 'version 1'
git -C "$r" branch topic
git -C "$r" pack-refs --all
git -C "$r" branch loose
commits "$r" 2 b.txt
printf 'stashed\n' >> "$r/a.txt"
git -C "$r" stash push -q -m 'work in progress'
printf 'dirty\n' >> "$r/b.txt"
printf 'staged\n' > "$r/c.txt"
git -C "$r" add c.txt
printf 'untracked\n' > "$r/u.txt"
printf '.env\nbuild/\n' > "$r/.gitignore"
printf 'SECRET=1\n' > "$r/.env"
mkdir -p "$r/build"
printf 'out\n' > "$r/build/o"
printf 'crlf\r\nline\r\n' > "$r/crlf.txt"
git -C "$r" symbolic-ref refs/heads/alias refs/heads/main
git -C "$r" update-ref "refs/heads/$(printf 'caf\351')" HEAD
git -C "$r" update-ref "refs/heads/$(printf 'caf\350')" HEAD~1
git -C "$r" update-ref refs/notes/commits HEAD
printf '* filter=shout\n' > "$r/.git/info/attributes"
git -C "$r" config filter.shout.clean "touch '$scratch/filter-ran'; cat"
git -C "$r" config filter.shout.required true
printf '#!/bin/sh\ntouch "%s/hook-ran"\n' "$scratch" > "$r/.git/hooks/post-index-change"
chmod +x "$r/.git/hooks/post-index-change"
git -C "$r" update-index --assume-unchanged a.txt
# A stale lock and a loose object truncated to nothing, as a kill leaves them.
: > "$r/.git/index.lock.stale"

# A merge stopped on a conflict.
conflict "$root/merging"
git -C "$root/merging" merge side >/dev/null 2>&1 || true

# A rebase stopped on a conflict.
conflict "$root/rebasing"
git -C "$root/rebasing" checkout -q side
git -C "$root/rebasing" rebase main >/dev/null 2>&1 || true

# A cherry-pick stopped on a conflict.
conflict "$root/picking"
git -C "$root/picking" cherry-pick side~1 >/dev/null 2>&1 || true

# A bisect half done.
r=$root/bisecting
git init -q "$r"
commits "$r" 8 f
git -C "$r" bisect start -q 2>/dev/null || git -C "$r" bisect start >/dev/null
git -C "$r" bisect bad >/dev/null
git -C "$r" bisect good HEAD~7 >/dev/null

# Submodules, with their git directories under the superproject's .git/modules.
up=$scratch/upstream-lib
git init -q "$up"
commits "$up" 2 lib.c
r=$root/super
git init -q "$r"
commits "$r" 1 main.c
git -C "$r" submodule -q add "$up" lib
git -C "$r" commit -q -m 'add lib'

# A linked worktree inside the tree, with a detached head and a staged change.
r=$root/linked
git init -q "$r/main"
commits "$r/main" 2 m
git -C "$r/main" worktree add -q --detach "$r/wt" HEAD~1
printf 'staged in wt\n' > "$r/wt/w"
git -C "$r/wt" add w

# LFS objects.
r=$root/lfs
git init -q "$r"
git -C "$r" lfs install --local >/dev/null
git -C "$r" lfs track '*.bin' >/dev/null
head -c 100000 /dev/urandom > "$r/blob.bin"
git -C "$r" add .gitattributes blob.bin
git -C "$r" commit -q -m lfs

# Reftable refs, and SHA-256 objects, and both.
git init -q --ref-format=reftable "$root/reftable"
commits "$root/reftable" 3 r
git -C "$root/reftable" branch other HEAD~1
git init -q --object-format=sha256 "$root/sha256"
commits "$root/sha256" 3 s
git init -q --object-format=sha256 --ref-format=reftable "$root/sha256-reftable"
commits "$root/sha256-reftable" 2 t

# Shallow, and grafted.
src=$scratch/upstream-long
git init -q "$src"
commits "$src" 6 l
git clone -q --depth 2 "file://$src" "$root/shallow"
r=$root/grafted
git clone -q "file://$src" "$r"
git -C "$r" replace --graft HEAD~2 HEAD~4

# A nested repository with no commit, and a bare one with a relative alternate.
mkdir -p "$root/nest/vendor"
git init -q "$root/nest"
commits "$root/nest" 1 top
git init -q "$root/nest/vendor/x"
git clone -q --bare "file://$src" "$root/nest/child.git"
git clone -q --bare --shared "$root/nest/child.git" "$root/nest/borrow.git"
printf '../../child.git/objects\n' > "$root/nest/borrow.git/objects/info/alternates"

# Everything packed in one, loose in another.
git -C "$root/shallow" repack -q -a -d

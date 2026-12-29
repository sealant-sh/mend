#!/bin/sh
# Prints what git says about every repository git-states.sh made under $1, with the scratch
# directory $2's config: status, refs, stashes, worktrees, submodules, LFS files, the object and
# ref formats, and a full fsck. Two trees that print the same are the same to git.
set -u
root=$1
scratch=$2
export HOME="$scratch/home"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$scratch/gitconfig"
for r in plain merging rebasing picking bisecting super linked/main linked/wt lfs reftable sha256 sha256-reftable shallow grafted nest nest/vendor/x nest/child.git nest/borrow.git; do
	d=$root/$r
	echo "== $r"
	git -C "$d" rev-parse --show-object-format --show-ref-format 2>&1
	git -C "$d" rev-parse HEAD 2>&1
	git -C "$d" symbolic-ref -q HEAD 2>&1
	git -C "$d" for-each-ref --format='%(refname) %(objectname) %(symref)' 2>&1
	git -C "$d" stash list 2>&1
	git -C "$d" log --all --format='%H %P %s' 2>&1 | head -50
	git -C "$d" status --porcelain=v2 --branch --untracked-files=all 2>&1
	git -C "$d" status 2>&1 | grep -E 'rebase|merg|cherry|bisect|conflict' || true
	git -C "$d" worktree list --porcelain 2>&1
	git -C "$d" submodule status 2>&1
	git -C "$d" lfs ls-files 2>&1 || true
	git -C "$d" fsck --full --strict --no-dangling 2>&1
	echo "fsck exit $?"
done

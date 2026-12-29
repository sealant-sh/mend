#!/bin/sh
# The writers of churn_tests.blood: they run until their process group is ended.
set -u
root=$1
scratch=$2
export HOME="$scratch/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$scratch/gitconfig"
mkdir -p "$root/w" "$root/s" "$scratch/outside"
i=0
( while :; do i=$((i+1)); printf '%s\n' "$i" > "$root/w/f$((i % 40))"; mv "$root/w/f$((i % 40))" "$root/w/g$((i % 40))" 2>/dev/null; head -c $((i % 9000)) /dev/zero >> "$root/w/grow"; if [ $((i % 200)) -eq 0 ]; then : > "$root/w/grow"; fi; done ) &
( while :; do rm -rf "$root/s/d"; mkdir "$root/s/d"; printf x > "$root/s/d/f"; rm -rf "$root/s/d"; ln -s "$scratch/outside" "$root/s/d"; done ) &
( n=0; while :; do n=$((n+1)); printf '%s\n' "$n" > "$root/repo/log$((n % 20))"; git -C "$root/repo" add -A 2>/dev/null; git -C "$root/repo" commit -q -m "c $n" 2>/dev/null; done ) &
( while :; do git -C "$root/repo" gc -q 2>/dev/null; sleep 0.2; done ) &
wait

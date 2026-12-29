# Mend

Your own cloud for coding agents.

This branch rewrites Mend in [Blood](https://github.com/anomalyco/blood). It runs a
Codex session in a Docker workspace, on one machine, for people working on Mend. For the Mend you can use today, see the `main` branch.

To try it, build the programs into one directory and start Mend:

```sh
blood build mend.main -o out/mend
blood build mend.server.main -o out/mend-server
blood build node.main -o out/mend-node
blood build guest.main --target x86_64-linux-musl -o out/mend-guest
docker build -t mend-base:dev images/base
out/mend server start
out/mend project add https://github.com/you/repo
out/mend codex "fix the failing test"
```

`docs/blood-architecture.md` has the plan and `AGENTS.md` says how to build it.

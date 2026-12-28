# Mend in Blood

Mend is your own cloud for coding agents: isolated workspaces that run Codex, Claude Code or any
command, driven from the `mend` CLI, a web console or another program over HTTP and WebSocket.

This is the `blood` branch, a rewrite of sealantd, sealant and Mend as one Blood codebase. The
TypeScript Mend stays on `main` until cut-over. Never merge between the two, and never change
`main`, its scheduled runs or the owner's servers from here. `docs/blood-architecture.md` says what
carries over, how the packages fit together and what is being built next. Work is tracked in Linear
under SLNT-1792.

Rules shared by every Sealant repo live in `../agent-home`. Its `pnpm verify`, receipt and changeset
rules describe `main` and do not apply here.

## Layout

- `apps/mend`: the `mend` CLI.
- `pkg/vmm`: the `Vmm` service, which every microVM monitor implements. `pkg/vmm/ch` is Cloud
  Hypervisor v54.
- `pkg/session`: the turn state machine, with its lease.
- `marrow`: our own microVM monitor for Linux KVM. It depends on nothing else here except
  `pkg/vmm`, so it can become its own repo.

## Working here

Read the Blood skill at `~/.blood/default/share/skill/SKILL.md` first. The compiler is young and its
diagnostics are good, so trust them over memory.

Native tests and builds need Clang 16 or newer. On NixOS:
`export BLOOD_CC=$(nix build --no-link --print-out-paths nixpkgs#llvmPackages_19.clang)/bin/clang`.

Before a commit, run these and see each pass:

```sh
blood check
blood lint
blood test
```

Tests tagged `kvm` start real guests and need `/dev/kvm`.

- Give every package a `caps` list. A pure package has `caps: []`, and only an app provides
  `std.sys.Host`.
- C and raw pointers stay inside the package that needs them. Everything else calls a `service`.
- A state machine with more than one writer is one pure transition function plus a `verify` model of
  it. The model also has a planted bug that it must catch.
- Blood's own crypto and TLS are unaudited. Put TLS in front with a reverse proxy, and use OpenSSL
  through `crypto.openssl` for real secrets.

Changes land by PR into `blood`, squash-merged once `checks` passes.

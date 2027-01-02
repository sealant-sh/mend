# Mend's web console

A static app that `mend-server` serves: Vite 7, React 19, TanStack Router and Query, and the Sheet
kit copied from today's Mend (`ui/`, see its README). It has no server of its own. Plan:
`docs/blood-phase4.md`, 4.2a.

## Building and serving it

```sh
pnpm -C web install --frozen-lockfile
pnpm -C web build                    # web/dist, with manifest.json and .br/.gz copies
mend-server --web web/dist ...       # or MEND_WEB_DIR=web/dist
```

The build's `manifest.json` names each file's SHA-256 and the API revision it was built for: the
SHA-256 of `docs/api/openapi.json` (`scripts/revision.mjs`), which the server works out as it
starts from the document it writes (`api.api_revision`). No file holds the hash. The server reads the build whole as it starts and serves it from memory. A
build it cannot serve (missing, half copied, or for another API) stops nothing: the server says why
in its log at Error, and the console's pages say how to fix it.

`mend server start` gives the server the console it finds as `mend-web` next to `mend`, or the one
`MEND_WEB_DIR` names. `pnpm -C web archive` packs the build as `out/mend-web-<build>.tar.gz`, which
unpacks to `mend-web/`; CI keeps it as the `mend-web` artifact of the `web` job. The same build
makes the same archive, byte for byte.

`pnpm -C web dev` runs Vite against a server on this machine (`MEND_DEV_SERVER`, by default
`http://127.0.0.1:8470`), from one origin, as in production.

## Checks

- `pnpm -C web check`: types, lint (no source writes HTML or runs a string: `scripts/sinks.mjs`),
  the kit's copy against `main` (`scripts/kit.mjs check`), and the unit tests.
- `pnpm -C web build` fails over the first load's budget: 250 KiB of JavaScript gzipped
  (`scripts/budget.mjs`).
- `MEND_SERVER_BIN=… pnpm -C web e2e`: the browser suite, a real Chromium against a real
  `mend-server` and a Postgres container of its own (`e2e/rig.ts`), on the host's network: on a
  Mac, turn on host networking in Docker Desktop's settings (Resources, Network) before running
  it. Each test fails on any error
  the console writes, any request the content policy blocks, and any axe violation where it
  checks. `e2e/states.spec.ts` photographs every state in light and dark at 1280 and 390 px into
  `e2e/.out/states`, with a contact sheet (`index.html`); CI keeps them as the `console-states`
  artifact. Each state's ARIA snapshot is committed under `e2e/aria`: after a change to what a
  page says, run with `--update-snapshots` and read the difference.

## Rules

- Untrusted text (agents, repositories, terminals, names, the server's log) is only ever React
  text. The content policy's Trusted Types refuse HTML sinks in the browser too.
- A failure is shown in the console's own words, from the server's code and words
  (`src/lib/words.ts`), never an exception's text, and always says what to do next.
- Organizations are named nowhere until the person belongs to a second one.
- Looks and words follow `DESIGN.md` on `main` and the `sealant-design` skill.

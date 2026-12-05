import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { Config, Effect, Option } from "effect";

/**
 * Where Mend keeps its machine state — the store, keys, run sockets:
 * `$XDG_CONFIG_HOME/mend`, defaulting to `~/.config/mend`. Installs from before the XDG move
 * keep working: when only the legacy `~/.mend` exists, it stays authoritative — nothing is
 * silently relocated. Injectable inputs so the decision table is testable.
 */
export const resolveMendHome = (input: {
  readonly xdgConfigHome: string | undefined;
  readonly homedir: string;
  readonly exists: (candidate: string) => boolean;
}): string => {
  const configHome =
    input.xdgConfigHome === undefined || input.xdgConfigHome === ""
      ? path.join(input.homedir, ".config")
      : input.xdgConfigHome;
  const preferred = path.join(configHome, "mend");
  const legacy = path.join(input.homedir, ".mend");
  return !input.exists(preferred) && input.exists(legacy) ? legacy : preferred;
};

export const mendHome = (): string =>
  resolveMendHome({
    xdgConfigHome: process.env["XDG_CONFIG_HOME"],
    homedir: os.homedir(),
    exists: fs.existsSync,
  });

/** Whether something is at `candidate`, read without blocking the event loop. */
const pathExists = (candidate: string): Effect.Effect<boolean> =>
  Effect.promise(() =>
    fsp.access(candidate).then(
      () => true,
      () => false,
    ),
  );

/**
 * `mendHome` for the server: `XDG_CONFIG_HOME` read through the current `ConfigProvider`, and the
 * two candidate directories checked without blocking. Same decision table as `resolveMendHome`.
 */
export const mendHomeConfig: Effect.Effect<string, Config.ConfigError> = Effect.gen(function* () {
  const xdgConfigHome = Option.getOrUndefined(
    yield* Config.option(Config.String("XDG_CONFIG_HOME")),
  );
  const homedir = os.homedir();
  const present = new Set<string>();
  const configHome = xdgConfigHome === undefined ? path.join(homedir, ".config") : xdgConfigHome;
  for (const candidate of [path.join(configHome, "mend"), path.join(homedir, ".mend")]) {
    if (yield* pathExists(candidate)) present.add(candidate);
  }
  return resolveMendHome({ xdgConfigHome, homedir, exists: (candidate) => present.has(candidate) });
});

/** `MEND_STORE_ROOT`, else `<mend home>/store`. */
export const storeRootConfig: Effect.Effect<string, Config.ConfigError> = Effect.gen(function* () {
  const configured = yield* Config.option(Config.String("MEND_STORE_ROOT"));
  return Option.isSome(configured) ? configured.value : path.join(yield* mendHomeConfig, "store");
});

/**
 * The named variables, each read through the current `ConfigProvider`, absent when unset or empty.
 * Feeds the pure `resolve*` functions that validate a group of settings together.
 */
export const envRecordConfig = <const K extends string>(
  keys: ReadonlyArray<K>,
): Effect.Effect<{ readonly [P in K]?: string }, Config.ConfigError> =>
  Effect.gen(function* () {
    const values: { [P in K]?: string } = {};
    for (const key of keys) {
      const value = yield* Config.option(Config.String(key));
      if (Option.isSome(value)) values[key] = value.value;
    }
    return values;
  });

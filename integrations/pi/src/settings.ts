/**
 * What a person set for Mend in pi, kept between runs in pi's agent folder (`mend/settings.json`):
 * the agent a new Mend session runs, whether the session's files are copied into the folder, and
 * whether the agent asks before it acts. Beside it, the last model list Mend gave for each agent,
 * so `/model` lists Mend's models before `mend acp` has started.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const ModelEntry = Type.Object({ id: Type.String(), name: Type.String() });
export type ModelEntry = Static<typeof ModelEntry>;

/** One agent's choices, as `mend acp`'s Model and Thinking options last listed them. */
const Catalog = Type.Object({
  models: Type.Array(ModelEntry),
  efforts: Type.Array(Type.String()),
});
export type Catalog = Static<typeof Catalog>;

const Stored = Type.Object({
  /** The agent a new session runs; null for `mend acp`'s own default. */
  harness: Type.Union([Type.String(), Type.Null()]),
  /** Copy the session's files into the folder (`mend acp` without `--no-mirror`). */
  copy: Type.Boolean(),
  /** Ask before acting, for every turn. */
  approvals: Type.Union([Type.Literal("ask"), Type.Literal("bypass")]),
  catalogs: Type.Record(Type.String(), Catalog),
});
export type MendSettings = Static<typeof Stored>;

export const DEFAULT_SETTINGS: MendSettings = {
  harness: null,
  copy: false,
  approvals: "bypass",
  catalogs: {},
};

/** The key a catalog is kept under for `mend acp`'s own default agent. */
export const DEFAULT_HARNESS_KEY = "";

export class SettingsFile {
  readonly #file: string;
  #current: MendSettings;

  constructor(agentDirectory: string) {
    this.#file = path.join(agentDirectory, "mend", "settings.json");
    this.#current = SettingsFile.#read(this.#file);
  }

  static #read(file: string): MendSettings {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      // A file from an older or newer version keeps what still reads; the rest is the default.
      const merged: unknown =
        typeof parsed === "object" && parsed !== null ? { ...DEFAULT_SETTINGS, ...parsed } : parsed;
      return Value.Check(Stored, merged) ? merged : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  }

  get current(): MendSettings {
    return this.#current;
  }

  /** Change and keep: the file is written whole, a temporary file renamed over it. */
  update(change: Partial<MendSettings>): MendSettings {
    this.#current = { ...this.#current, ...change };
    mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.#current, null, 2)}\n`);
    renameSync(temporary, this.#file);
    return this.#current;
  }
}

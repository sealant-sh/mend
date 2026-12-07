import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { CheckoutCapture } from "../src/capture.ts";
import { FolderHandoff } from "../src/folder.ts";
import { AcpSettings } from "../src/settings.ts";
import { layerMendMemory } from "./support/mend-memory.ts";

const Settings: Layer.Layer<AcpSettings> = Layer.succeed(
  AcpSettings,
  AcpSettings.of({
    harness: "codex",
    project: null,
    client: null,
    mirror: true,
    threadId: null,
    stateDirectory: os.tmpdir(),
    version: "test",
  }),
);

const Folder = FolderHandoff.layerNoDeps.pipe(
  Layer.provide(Layer.mergeAll(layerMendMemory, Settings, CheckoutCapture.layerInProcess)),
);

/** A git checkout whose origin carries a token, removed with the test. */
const checkoutWithToken = Effect.acquireRelease(
  Effect.sync(() => {
    const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-folder-")));
    execFileSync("git", ["init", "-q", top]);
    execFileSync("git", [
      "-C",
      top,
      "remote",
      "add",
      "origin",
      "https://ana:ghp_secret123@github.com/acme/other.git",
    ]);
    return top;
  }),
  (top) => Effect.sync(() => fs.rmSync(top, { recursive: true, force: true })),
);

describe("FolderHandoff", () => {
  it.effect("refuses a folder no project matches without repeating its origin's token", () =>
    Effect.gen(function* () {
      const top = yield* checkoutWithToken;
      const folder = yield* FolderHandoff;
      const refused = yield* folder.projectOf(top).pipe(Effect.flip);
      expect(refused._tag).toBe("FolderRefused");
      expect(refused.message).toContain("mend adopt https://github.com/acme/other.git");
      expect(refused.message).not.toContain("ghp_secret123");
      expect(refused.message).not.toContain("ana:");
    }).pipe(Effect.scoped, Effect.provide(Folder)),
  );
});

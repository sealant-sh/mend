import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";

import { Registry, type RegistryRow, rowOfThread } from "../src/registry.ts";
import { AcpSettings } from "../src/settings.ts";

const stateDirectory = Layer.effect(
  AcpSettings,
  Effect.acquireRelease(
    Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-registry-"))),
    (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
  ).pipe(
    Effect.map((directory) =>
      AcpSettings.of({
        harness: "codex",
        project: null,
        client: null,
        mirror: true,
        threadId: null,
        bb: false,
        stateDirectory: directory,
        version: "test",
      }),
    ),
  ),
);

const RegistryTest = Registry.layer.pipe(
  Layer.provideMerge(stateDirectory),
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

const row = (localId: string, fields: Partial<RegistryRow> = {}): RegistryRow => ({
  localId,
  sessionId: `session-${localId}`,
  worktreeId: null,
  server: "http://mend.test",
  cwd: "/home/a/app",
  threadId: null,
  client: "bb",
  harness: "codex",
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: `2026-12-07T10:00:${localId.padStart(2, "0")}.000Z`,
  ...fields,
});

describe("Registry", () => {
  it.effect("keeps every row when many writers record sessions at once", () =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const ids = Array.from({ length: 40 }, (_, index) => String(index));
      yield* Effect.forEach(ids, (id) => registry.put(row(id)), { concurrency: "unbounded" });
      const rows = yield* registry.list;
      expect(rows.map((entry) => entry.localId).toSorted()).toEqual(ids.toSorted());
      expect(rows[0]?.localId).toBe("39");
    }).pipe(Effect.provide(RegistryTest)),
  );

  it.effect("keeps one whole row when two writers record the same session", () =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      yield* Effect.all(
        [registry.put(row("1", { worktreeId: "a" })), registry.put(row("1", { worktreeId: "b" }))],
        { concurrency: "unbounded" },
      );
      const kept = yield* registry.get("1");
      expect(Option.map(kept, (entry) => entry.worktreeId).pipe(Option.getOrNull)).toMatch(
        /^[ab]$/,
      );
    }).pipe(Effect.provide(RegistryTest)),
  );

  it.effect("skips what a writer that died left: a temporary file, or a file that is no row", () =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const settings = yield* AcpSettings;
      yield* registry.put(row("1"));
      const folder = path.join(settings.stateDirectory, "sessions");
      // Died between writing its temporary file and renaming it over the row.
      fs.writeFileSync(path.join(folder, ".2.4242.abc.tmp"), JSON.stringify(row("2")));
      fs.writeFileSync(path.join(folder, "3.json"), '{"localId":"3"');
      expect((yield* registry.list).map((entry) => entry.localId)).toEqual(["1"]);
      yield* registry.put(row("2"));
      expect((yield* registry.list).map((entry) => entry.localId)).toEqual(["2", "1"]);
    }).pipe(Effect.provide(RegistryTest)),
  );

  it.effect("keeps rows only its owner reads, naming the server without credentials", () =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const settings = yield* AcpSettings;
      yield* registry.put(row("1", { server: "https://ana:hunter2@mend.example.com/" }));
      const folder = path.join(settings.stateDirectory, "sessions");
      const file = path.join(folder, "1.json");
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, "utf8")).not.toContain("hunter2");
      expect(
        Option.map(yield* registry.get("1"), (entry) => entry.server).pipe(Option.getOrNull),
      ).toBe("https://mend.example.com");
    }).pipe(Effect.provide(RegistryTest)),
  );

  it.effect("refuses a local id that would name a file outside its folder", () =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const failed = yield* registry.put(row("../escape")).pipe(Effect.flip);
      expect(failed._tag).toBe("RegistryError");
    }).pipe(Effect.provide(RegistryTest)),
  );
});

describe("rowOfThread", () => {
  it("finds a thread's session only in the same folder on the same server", () => {
    const rows = [
      row("1", { threadId: "t", cwd: "/elsewhere" }),
      row("2", { threadId: "t", sessionId: null }),
      row("3", { threadId: "t" }),
    ];
    expect(
      rowOfThread(rows, { server: "http://mend.test", cwd: "/home/a/app", threadId: "t" })?.localId,
    ).toBe("3");
    expect(
      rowOfThread(rows, { server: "http://other", cwd: "/home/a/app", threadId: "t" }),
    ).toBeUndefined();
  });
});

describe("rowOfThread", () => {
  it("never names a row whose first prompt is still open, answered or not", () => {
    const where = { server: "http://mend.test", cwd: "/home/a/app", threadId: "t" };
    const pending = {
      projectId: "p",
      cutAt: "2026-12-07T10:00:00.000Z",
      snapshot: "0".repeat(40),
      bundle: "x.bundle",
    };
    expect(rowOfThread([row("1", { threadId: "t", pending })], where)).toBeUndefined();
    expect(rowOfThread([row("2", { threadId: "t" })], where)?.localId).toBe("2");
  });
});

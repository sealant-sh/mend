import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Layer, Ref, Schedule, Scope } from "effect";

import { Mirror, type MirrorSignal } from "../../src/mirror/mirror.ts";
import { type MirrorReport, MirrorReports } from "../../src/mirror/report.ts";
import { AcpSettings } from "../../src/settings.ts";
import { expectedTree, folderTree, makeCheckout, NodeFiles, writeEntry } from "./folder.ts";
import { file, layerMemory, MemoryMend, treeOf, WORKTREE } from "./memory-source.ts";

const START = treeOf({ "README.md": file("hello\n"), "src/app.ts": file("app\n") });
const SESSION = treeOf({
  "README.md": file("session\n"),
  "src/app.ts": file("app\n"),
  "NEW.md": file("new\n"),
});

class SaidReports extends Context.Service<
  SaidReports,
  Ref.Ref<ReadonlyArray<readonly [string, MirrorReport]>>
>()("@mend/acp/test/mirror/SaidReports") {}

const reportsMemory: Layer.Layer<MirrorReports | SaidReports> = Layer.effectContext(
  Effect.gen(function* () {
    const said = yield* Ref.make<ReadonlyArray<readonly [string, MirrorReport]>>([]);
    return Context.make(
      MirrorReports,
      MirrorReports.of({
        report: (localId, list) =>
          Ref.update(said, (all) => [...all, ...list.map((report) => [localId, report] as const)]),
      }),
    ).pipe(Context.add(SaidReports, said));
  }),
);

/** The copy over a memory Mend whose worktree starts from `START` at `baseSha`. */
const mirrorOver = (options: { readonly baseSha?: string; readonly enabled?: boolean } = {}) =>
  Mirror.layer.pipe(
    // The tests drive the memory Mend and read what was said, so those stay in their context.
    Layer.provideMerge(
      Layer.mergeAll(
        layerMemory({
          start: START,
          base: START,
          ...(options.baseSha === undefined ? {} : { baseSha: options.baseSha }),
        }),
        reportsMemory,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        NodeFiles,
        Layer.succeed(
          AcpSettings,
          AcpSettings.of({
            harness: "codex",
            project: null,
            client: null,
            mirror: options.enabled ?? true,
            threadId: null,
            bb: false,
            stateDirectory: os.tmpdir(),
            version: "test",
          }),
        ),
      ),
    ),
  );

const attached = (
  cwd: string,
  fields: Partial<Extract<MirrorSignal, { _tag: "Attached" }>> = {},
): MirrorSignal => ({
  _tag: "Attached",
  localId: "local-1",
  cwd,
  sessionId: "session-1",
  worktreeId: WORKTREE,
  how: "started",
  leftBehind: [],
  ...fields,
});

/** Waits, on the real clock, until `check` stops throwing. */
const eventually = (check: () => void) =>
  Effect.try({ try: check, catch: (error) => error }).pipe(
    Effect.retry({ schedule: Schedule.spaced("25 millis"), times: 400 }),
  );

const said = Effect.flatMap(SaidReports, Ref.get);

describe("the live copy follows a session", () => {
  it.live("copies a session started from the folder as its captures arrive", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mirror.handle(attached(checkout.top));
      yield* mend.capture(SESSION);
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      expect(yield* said).toEqual([]);
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("runs exactly one more pass for any number of triggers during a pass", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mend.capture(SESSION);
      const gate = yield* Deferred.make<void>();
      yield* mend.update((w) => ({ ...w, listingGate: Deferred.await(gate) }));

      yield* mirror.handle(attached(checkout.top));
      yield* eventually(() => expect(Effect.runSync(mend.world).listings).toBe(1));
      // Three triggers while the first pass waits.
      yield* mirror.handle({ _tag: "Resynced", localId: "local-1" });
      yield* mirror.handle({ _tag: "TurnEnded", localId: "local-1" });
      yield* mend.announce({ _tag: "Capture", worktreeId: WORKTREE });
      yield* mend.update((w) => ({ ...w, listingGate: Effect.void }));
      yield* Deferred.succeed(gate, undefined);

      yield* eventually(() => expect(Effect.runSync(mend.world).listings).toBe(2));
      yield* Effect.sleep("300 millis");
      expect((yield* mend.world).listings).toBe(2);
      expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION));
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live(
    "catches up by itself once Mend answers again",
    () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout(START);
        const mirror = yield* Mirror;
        const mend = yield* MemoryMend;
        yield* mirror.handle(attached(checkout.top));
        yield* mend.update((w) => ({ ...w, unreachable: true }));
        yield* mend.capture(SESSION);
        // The capture's event finds Mend unreachable.
        yield* Effect.sleep("300 millis");
        expect(folderTree(checkout.top)).toEqual(expectedTree(START));
        yield* mend.update((w) => ({ ...w, unreachable: false }));
        // No new event: the copy's own retry brings it level.
        yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      }).pipe(Effect.provide(mirrorOver())),
    15_000,
  );

  it.live("leaves the files, saves its state and lets go of the lock when it ends", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(mirrorOver(), scope);
      const mirror = Context.get(context, Mirror);
      const mend = Context.get(context, MemoryMend);
      yield* mirror.handle(attached(checkout.top));
      yield* mend.capture(SESSION);
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      yield* Scope.close(scope, Exit.void);

      expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION));
      expect(fs.existsSync(path.join(checkout.gitDir, "mend", "lock"))).toBe(false);
      expect(
        JSON.parse(fs.readFileSync(path.join(checkout.gitDir, "mend", "mirror.json"), "utf8"))
          .sessionId,
      ).toBe("session-1");
    }),
  );
});

describe("a worktree that is gone", () => {
  it.live("ends the folder's copy: the thread is told once and the lock is let go", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      const lock = path.join(checkout.gitDir, "mend", "lock");
      yield* mirror.handle(attached(checkout.top));
      yield* eventually(() => expect(fs.existsSync(lock)).toBe(true));
      yield* mend.update((w) => ({ ...w, gone: true }));
      yield* mirror.handle({ _tag: "Resynced", localId: "local-1" });
      yield* eventually(() => expect(fs.existsSync(lock)).toBe(false));
      expect(yield* said).toEqual([
        ["local-1", { _tag: "ChatOnly", reason: { _tag: "WorktreeGone" } }],
      ]);
      // Another session can take the folder now.
      yield* mirror.handle(attached(checkout.top, { localId: "local-2", sessionId: "session-2" }));
      yield* eventually(() => expect(fs.existsSync(lock)).toBe(true));
    }).pipe(Effect.provide(mirrorOver())),
  );
});

describe("which folders get a copy", () => {
  it.live("copies under the checkout's top when the tool opened a folder inside it", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mirror.handle(attached(path.join(checkout.top, "src")));
      yield* mend.capture(SESSION);
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      expect(fs.existsSync(path.join(checkout.top, "src", "NEW.md"))).toBe(false);
      expect(fs.existsSync(path.join(checkout.gitDir, "mend", "mirror.json"))).toBe(true);
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("a loaded session in a clean checkout of its base copies from the base", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mend.update((w) => ({ ...w, baseSha: checkout.head }));
      yield* mirror.handle(attached(checkout.top, { how: "loaded" }));
      yield* mend.capture(SESSION);
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      const state = JSON.parse(
        fs.readFileSync(path.join(checkout.gitDir, "mend", "mirror.json"), "utf8"),
      );
      expect(state.from).toBe("base");
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live(
    "a loaded session in a folder with changes gets chat only, and the base to check out",
    () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout(START);
        const mirror = yield* Mirror;
        const mend = yield* MemoryMend;
        yield* mend.update((w) => ({ ...w, baseSha: checkout.head }));
        writeEntry(checkout.top, "README.md", file("local change\n"));
        yield* mirror.handle(attached(checkout.top, { how: "loaded" }));
        yield* mend.capture(SESSION);
        yield* Effect.sleep("200 millis");
        expect(folderTree(checkout.top)["README.md"]).toBe("local change\n");
        expect(yield* said).toEqual([
          [
            "local-1",
            {
              _tag: "ChatOnly",
              reason: {
                _tag: "FolderMismatch",
                baseSha: checkout.head,
                head: checkout.head,
                clean: false,
              },
            },
          ],
        ]);
        expect(fs.existsSync(path.join(checkout.gitDir, "mend", "lock"))).toBe(false);
      }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("a loaded session continues in a folder that already copies it", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mirror.handle(attached(checkout.top));
      yield* mend.capture(SESSION);
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(SESSION)));
      yield* mirror.stop("local-1");

      // The folder is no longer clean at the base, and it is this session's copy: it goes on.
      const next = treeOf({ ...Object.fromEntries(SESSION), "NEW.md": file("newer\n") });
      yield* mend.capture(next);
      yield* mirror.handle(attached(checkout.top, { localId: "local-2", how: "loaded" }));
      yield* eventually(() => expect(folderTree(checkout.top)).toEqual(expectedTree(next)));
      expect(yield* said).toEqual([]);
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("a second copy into the same folder gets chat only", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      yield* mirror.handle(attached(checkout.top));
      yield* mirror.handle(attached(checkout.top, { localId: "local-2", sessionId: "session-2" }));
      const reports = yield* said;
      expect(reports.map(([localId, report]) => [localId, report._tag])).toEqual([
        ["local-2", "ChatOnly"],
      ]);
      const [, report] = reports[0] ?? [];
      expect(report?._tag === "ChatOnly" && report.reason._tag).toBe("Busy");
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("a folder that is no checkout gets chat only", () =>
    Effect.gen(function* () {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-plain-"));
      const mirror = yield* Mirror;
      yield* mirror.handle(attached(folder));
      const reports = yield* said;
      expect(reports.map(([, report]) => report._tag === "ChatOnly" && report.reason._tag)).toEqual(
        ["NotACheckout"],
      );
      fs.rmSync(folder, { recursive: true, force: true });
    }).pipe(Effect.provide(mirrorOver())),
  );

  it.live("--no-mirror copies nothing and says nothing", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(START);
      const mirror = yield* Mirror;
      const mend = yield* MemoryMend;
      yield* mirror.handle(attached(checkout.top));
      yield* mend.capture(SESSION);
      yield* Effect.sleep("200 millis");
      expect(folderTree(checkout.top)).toEqual(expectedTree(START));
      expect(fs.existsSync(path.join(checkout.gitDir, "mend"))).toBe(false);
      expect(yield* said).toEqual([]);
    }).pipe(Effect.provide(mirrorOver({ enabled: false }))),
  );
});

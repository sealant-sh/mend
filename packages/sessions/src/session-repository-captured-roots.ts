import type { WorktreeId } from "@mend/domain";
import {
  BlobStore,
  type CaptureManifest,
  captureIdOf,
  captureKeys,
  sectionOfEntry,
  type WorkspaceSection,
} from "@mend/store";
import { Clock, Effect } from "effect";

import type { makeCapturedAttaches } from "./session-repository-captured-attaches.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";
import type { makeCapturedPacks } from "./session-repository-captured-packs.ts";
import { gitFailure, initialWorkspaceTree } from "./session-repository-captured-words.ts";
import { SessionRepository } from "./session-repository.ts";

/** The class's directory for the harness home: the root carries it, and no checkout does. */
const HARNESS_ENTRY = "harness";

/**
 * The first capture of a plain folder, as sealantd reads one (ADR-0016, "The plain root"): a git
 * section that names nothing. A main root is plain because its head is.
 */
const plainManifest = (input: {
  readonly worktreeId: string;
  readonly epoch: number;
  readonly createdAt: number;
  readonly workspace: WorkspaceSection;
}): CaptureManifest => ({
  worktree_id: input.worktreeId,
  n: 0,
  parent: null,
  epoch: input.epoch,
  seq: 0,
  kind: "checkpoint",
  created_at: new Date(input.createdAt).toISOString(),
  sections: {
    git: { packs: [], refs: {}, head: "", fsck: "verified" },
    workspace: input.workspace,
    bulk: "pending",
  },
});

/** The folder around a worktree's checkouts on its own chain, and a standby's. */
export const makeCapturedRoots = (
  ctx: CapturedRepositoryContext,
  prior: ReturnType<typeof makeCapturedPacks> & ReturnType<typeof makeCapturedAttaches>,
) => {
  const { blobs, captureChains, channel } = ctx;
  const { blobFailure, claimCaptureZero, headManifest } = prior;

  const putAll = (objects: ReadonlyMap<string, Uint8Array>) =>
    Effect.forEach(
      objects,
      ([key, bytes]) =>
        blobs.put(key, bytes, { ifAbsent: true }).pipe(Effect.catch(blobFailure("", "put"))),
      { discard: true },
    );

  const stored = Effect.fnUntraced(function* (manifest: CaptureManifest) {
    const bytes = new Uint8Array(Buffer.from(JSON.stringify(manifest), "utf8"));
    const captureId = captureIdOf(bytes);
    const manifestKey = captureKeys(manifest.worktree_id, manifest.epoch).manifest(captureId);
    yield* putAll(new Map([[manifestKey, bytes]]));
    return { captureId, manifestKey, manifest };
  });

  const emptyWorkspace = Effect.fnUntraced(function* (worktreeId: string, epoch: number) {
    const initial = initialWorkspaceTree(worktreeId, epoch);
    yield* putAll(initial.objects);
    return { root: initial.root, packs: [] } satisfies WorkspaceSection;
  });

  /**
   * The harness home a worktree had while it was one checkout is in that checkout's captures, and
   * sealantd restores a home from the main root alone. So the root starts from it: the
   * conversations of the worktree's sessions are where they were.
   */
  const homeOf = Effect.fnUntraced(function* (first: WorktreeId, root: WorktreeId, epoch: number) {
    const head = (yield* captureChains.headOf(first))?.head ?? null;
    if (head === null || head.n === 0) return null;
    const { workspace } = (yield* headManifest(head)).sections;
    const kept = yield* sectionOfEntry(workspace, HARNESS_ENTRY, captureKeys(root, epoch)).pipe(
      Effect.provideService(BlobStore, blobs),
      Effect.catch(blobFailure("", "read")),
    );
    if (kept === null) return null;
    yield* putAll(kept.objects);
    return kept.section;
  });

  const attachRoot: NonNullable<SessionRepository["Service"]["attachRoot"]> = (root, first) =>
    Effect.gen(function* () {
      yield* captureChains.init(root);
      const existing = yield* captureChains.headOf(root);
      if (existing?.head !== null && existing?.head !== undefined) return;
      const claimed = yield* claimCaptureZero("", root);
      if (claimed === "registered") return;
      yield* Effect.gen(function* () {
        const { epoch } = claimed;
        const workspace =
          (yield* homeOf(first, root, epoch)) ?? (yield* emptyWorkspace(root, epoch));
        const { captureId, manifestKey, manifest } = yield* stored(
          plainManifest({
            worktreeId: root,
            epoch,
            createdAt: yield* Clock.currentTimeMillis,
            workspace,
          }),
        );
        yield* captureChains
          .register({
            worktreeId: root,
            id: captureId,
            n: 0,
            parent: null,
            epoch,
            seq: 0n,
            kind: "checkpoint",
            manifestKey,
            sections: manifest.sections,
            gitFsck: "verified",
          })
          .pipe(Effect.mapError((error) => gitFailure("", "attach", `capture 0: ${error.reason}`)));
        const row = yield* captureChains.captureById(captureId);
        if (row !== null) channel.publish(row);
      }).pipe(Effect.ensuring(captureChains.release(root, claimed.epoch)));
    });

  const prepareStandbyRoot: NonNullable<SessionRepository["Service"]["prepareStandbyRoot"]> = (
    alias,
    epoch,
  ) =>
    Effect.gen(function* () {
      // Fixed per standby, so the same inputs address the same manifest.
      return yield* stored(
        plainManifest({
          worktreeId: alias,
          epoch,
          createdAt: epoch,
          workspace: yield* emptyWorkspace(alias, epoch),
        }),
      );
    });

  return { attachRoot, prepareStandbyRoot };
};

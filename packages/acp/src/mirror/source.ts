import type { WorktreeChangedFiles } from "@mend/api-contracts";
import { Context, type Effect, Schema, type Stream } from "effect";

import type { MirrorFrom } from "./state.ts";

/** The worktree is gone, or this login no longer sees it. The copy stops. */
export class WorktreeGone extends Schema.TaggedError<WorktreeGone>()("WorktreeGone", {
  worktreeId: Schema.String,
}) {}

/** The worktree has no capture yet: nothing to copy, and a later capture's event says when. */
export class NoCaptureYet extends Schema.TaggedError<NoCaptureYet>()("NoCaptureYet", {
  worktreeId: Schema.String,
}) {}

/** Mend could not be reached, refused this login, or answered in a shape this copy cannot read. */
export class SourceUnavailable extends Schema.TaggedError<SourceUnavailable>()(
  "SourceUnavailable",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/** The server is still preparing the file: ask again for the same bytes. */
export class RawPreparing extends Schema.TaggedError<RawPreparing>()("RawPreparing", {}) {}

/** The server is reading too many files at once: ask again later. */
export class RawBusy extends Schema.TaggedError<RawBusy>()("RawBusy", {}) {}

/** The server does not serve a file that large (2 GiB). */
export class RawTooLarge extends Schema.TaggedError<RawTooLarge>()("RawTooLarge", {}) {}

/** The capture the listing named no longer has the file. A later listing names another. */
export class RawMissing extends Schema.TaggedError<RawMissing>()("RawMissing", {}) {}

export type RawError = RawPreparing | RawBusy | RawTooLarge | RawMissing | SourceUnavailable;

/** What makes the copy look again: a capture of one worktree, or a stream that may have missed some. */
export type SourceEvent =
  | { readonly _tag: "Capture"; readonly worktreeId: string }
  | { readonly _tag: "Resync" };

/**
 * What the live copy reads of Mend: the listing, the bytes pinned to its capture, a worktree's
 * base commit, and the pointers that say a worktree's files moved. SLNT-1593's endpoints.
 */
export interface MirrorSourceShape {
  /** The server the copy reads, as `mirror.json` records it. */
  readonly server: Effect.Effect<string, SourceUnavailable>;
  /** `GET /worktrees/:id/changed-files?from=`. */
  readonly changedFiles: (
    worktreeId: string,
    from: MirrorFrom,
  ) => Effect.Effect<WorktreeChangedFiles, WorktreeGone | NoCaptureYet | SourceUnavailable>;
  /** `GET /worktrees/:id/raw?path=&capture=`: the bytes, as they arrive. */
  readonly raw: (
    worktreeId: string,
    path: string,
    captureId: string,
  ) => Stream.Stream<Uint8Array, RawError>;
  /** The worktree's base commit (`GET /worktrees/:id`). */
  readonly baseSha: (worktreeId: string) => Effect.Effect<string, WorktreeGone | SourceUnavailable>;
  /**
   * `GET /api/events`, reduced to what the copy acts on. It reconnects by itself; it fails only
   * when Mend refuses it, and the copy opens it again after a wait.
   */
  readonly events: Stream.Stream<SourceEvent, SourceUnavailable>;
}

export class MirrorSource extends Context.Service<MirrorSource, MirrorSourceShape>()(
  "@mend/acp/mirror/MirrorSource",
) {}

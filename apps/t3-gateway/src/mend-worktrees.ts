import {
  WorktreeBranchResult,
  WorktreeCommitResult,
  WorktreePullResult,
  WorktreeGitStatus,
  type WorktreeCommitRequest,
  WorktreeBranchRef,
  type WorktreeBranchAction,
} from "@mend/domain/workbench";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { MendDeviceRefused, MendUnavailable } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  MendCheckpoint,
  MendRangeDiff,
  MendWorktreeContents,
  MendSession,
  type MendWorktree,
  MendLocalWorktree,
  MendWorktreeCheckout,
} from "./mend-workbench.ts";
import {
  type MendCommand,
  type MendNewWorktree,
  type MendRawFile,
  type MendRawFileRequest,
  MendRawFileUnavailable,
  type MendRead,
  type MendRemoval,
  answered,
  decodeLocalWorktree,
  decodeLocalWorktreeOrNull,
  decodeRangeDiff,
  decodeSession,
  decodeWorktreeCheckout,
  decodeWorktreeDetail,
  decodeWorktreeListing,
  MendHttp,
} from "./mend-client.ts";

/** Worktrees in Mend: listed, made, joined, branched, pulled, committed and removed, with their checkpoints, diffs and files. */
export interface MendWorktreesShape {
  /** `GET /api/projects/:id/worktrees`: the project's worktrees. */
  readonly listWorktrees: (
    deviceToken: string,
    projectId: string,
  ) => MendRead<ReadonlyArray<MendWorktree>>;
  /** The owner explicitly creates or checks out a worktree branch. */
  readonly worktreeBranches: (
    deviceToken: string,
    worktreeId: string,
  ) => MendRead<ReadonlyArray<WorktreeBranchRef>>;
  readonly changeWorktreeBranch: (
    deviceToken: string,
    worktreeId: string,
    action: WorktreeBranchAction,
  ) => MendCommand<WorktreeBranchResult>;
  /** Pull the owner's configured upstream, without landing or starting a turn. */
  readonly pullWorktree: (
    deviceToken: string,
    worktreeId: string,
  ) => MendCommand<WorktreePullResult>;
  /** Commit locally on the owner's current branch, without landing. */
  readonly commitWorktree: (
    deviceToken: string,
    worktreeId: string,
    input: WorktreeCommitRequest,
  ) => MendCommand<WorktreeCommitResult>;
  /** Read uncommitted paths for the commit picker; older Mend servers answer no endpoint. */
  readonly worktreeGitStatus: (
    deviceToken: string,
    worktreeId: string,
  ) => MendRead<WorktreeGitStatus | null>;
  /**
   * `DELETE /api/worktrees/:id`, never with `force`: only Mend, asked by the change's owner,
   * removes a change that is not on origin.
   */
  readonly removeWorktree: (
    deviceToken: string,
    worktreeId: string,
  ) => Effect.Effect<MendRemoval, MendDeviceRefused | MendUnavailable>;
  /** The worktree's checkpoint chain, oldest first (`GET /api/worktrees/:id`). */
  readonly worktreeCheckpoints: (
    deviceToken: string,
    worktreeId: string,
  ) => MendRead<ReadonlyArray<MendCheckpoint>>;
  /**
   * `GET /api/worktrees/:id/diff?from=&to=`: a slice of the chain, from a checkpoint (or the
   * worktree's base, for null) to a later one.
   */
  readonly worktreeDiff: (
    deviceToken: string,
    worktreeId: string,
    range: {
      readonly from: string | null;
      readonly to: string;
      readonly ignoreWhitespace: boolean;
    },
  ) => MendRead<MendRangeDiff>;
  /** `GET|HEAD /api/worktrees/:id/raw`: one file's bytes, current or at a pinned capture, whole or one range. */
  readonly openRawFile: (
    deviceToken: Redacted.Redacted,
    worktreeId: string,
    input: MendRawFileRequest,
  ) => Effect.Effect<MendRawFile, MendRawFileUnavailable | MendDeviceRefused, Scope.Scope>;
  readonly worktreeContents: (
    deviceToken: string,
    worktreeId: string,
    question:
      | { readonly path: string; readonly at: string | null }
      | {
          readonly query: string;
          readonly caseSensitive: boolean;
          readonly wholeWord: boolean;
          readonly regex: boolean;
          readonly limit: number;
        },
  ) => MendCommand<MendWorktreeContents>;
  /** `PUT /api/worktrees/:id/contents`, enforced by Mend's owner/shared-control boundary. */
  readonly writeWorktreeFile: (
    deviceToken: string,
    worktreeId: string,
    input: { readonly path: string; readonly contents: string },
  ) => MendCommand<{ readonly path: string }>;
  /** `POST /api/projects/:id/worktrees`: a standalone checkout owned by the caller. */
  readonly createWorktree: (
    deviceToken: string,
    projectId: string,
    input: MendNewWorktree,
  ) => MendCommand<MendWorktreeCheckout>;
  /**
   * `POST /api/worktrees/:id/sessions`: a session owned by the caller in an existing worktree
   * (`NewWorktreeSession` in @mend/api-contracts), origin `mend`.
   */
  readonly joinWorktree: (
    deviceToken: string,
    worktreeId: string,
    input: { readonly harness: string; readonly label: string | null },
  ) => MendCommand<MendSession>;
  /** Read-only lookup; opening a project never starts Local. */
  readonly findLocalWorktree: (
    deviceToken: string,
    projectId: string,
  ) => MendRead<MendLocalWorktree | null>;
  /** Explicit Local/preview start; Mend preserves the shared checkout. */
  readonly startLocalWorktree: (
    deviceToken: string,
    projectId: string,
  ) => MendCommand<MendLocalWorktree>;
}

/** Worktrees in Mend: listed, made, joined, branched, pulled, committed and removed, with their checkpoints, diffs and files. */
export class MendWorktrees extends Context.Service<MendWorktrees, MendWorktreesShape>()("@mend/t3-gateway/MendWorktrees") {}

export const makeMendWorktrees: Effect.Effect<MendWorktreesShape, never, MendHttp> = Effect.gen(function* () {
    const { read, command, removal, openRawAt, contentsAt } = yield* MendHttp;
    const listWorktrees = (deviceToken: string, projectId: string) =>
      read(
        "GET /api/projects/:id/worktrees",
        `/api/projects/${encodeURIComponent(projectId)}/worktrees`,
        deviceToken,
        decodeWorktreeListing,
      ).pipe(Effect.map((listing) => listing.worktrees));
    const worktreeBranches: MendWorktreesShape["worktreeBranches"] = (
      deviceToken,
      worktreeId,
    ) =>
      read(
        "GET /api/worktrees/:id/branches",
        `/api/worktrees/${encodeURIComponent(worktreeId)}/branches`,
        deviceToken,
        Schema.decodeUnknownEffect(Schema.Array(WorktreeBranchRef)),
      );
    const changeWorktreeBranch: MendWorktreesShape["changeWorktreeBranch"] = (
      deviceToken,
      worktreeId,
      action,
    ) =>
      answered(
        command(
          "changeWorktreeBranch",
          `/api/worktrees/${encodeURIComponent(worktreeId)}/branch`,
          deviceToken,
          action,
          Schema.decodeUnknownEffect(WorktreeBranchResult),
        ),
        "changeWorktreeBranch",
      );
    const pullWorktree: MendWorktreesShape["pullWorktree"] = (token, id) =>
      answered(
        command(
          "pullWorktree",
          `/api/worktrees/${encodeURIComponent(id)}/pull`,
          token,
          {},
          Schema.decodeUnknownEffect(WorktreePullResult),
        ),
        "pullWorktree",
      );
    const commitWorktree: MendWorktreesShape["commitWorktree"] = (token, id, input) =>
      answered(
        command(
          "commitWorktree",
          `/api/worktrees/${encodeURIComponent(id)}/commit`,
          token,
          input,
          Schema.decodeUnknownEffect(WorktreeCommitResult),
        ),
        "commitWorktree",
      );
    const worktreeGitStatus: MendWorktreesShape["worktreeGitStatus"] = (token, id) =>
      read(
        "GET /api/worktrees/:id/git-status",
        `/api/worktrees/${encodeURIComponent(id)}/git-status`,
        token,
        Schema.decodeUnknownEffect(WorktreeGitStatus),
      );
    const removeWorktree = (deviceToken: string, worktreeId: string) =>
      removal(
        "DELETE /api/worktrees/:id",
        `/api/worktrees/${encodeURIComponent(worktreeId)}`,
        deviceToken,
      );
    const worktreeCheckpoints = (deviceToken: string, worktreeId: string) =>
      read(
        "GET /api/worktrees/:id",
        `/api/worktrees/${encodeURIComponent(worktreeId)}`,
        deviceToken,
        decodeWorktreeDetail,
      ).pipe(Effect.map((detail) => detail.checkpoints));
    const worktreeDiff = (
      deviceToken: string,
      worktreeId: string,
      range: {
        readonly from: string | null;
        readonly to: string;
        readonly ignoreWhitespace: boolean;
      },
    ) => {
      const query = new URLSearchParams({ to: range.to });
      if (range.from !== null) query.set("from", range.from);
      if (range.ignoreWhitespace) query.set("whitespace", "ignore");
      return read(
        "GET /api/worktrees/:id/diff",
        `/api/worktrees/${encodeURIComponent(worktreeId)}/diff?${query.toString()}`,
        deviceToken,
        decodeRangeDiff,
      );
    };
    const openRawFile: MendWorktreesShape["openRawFile"] = (token, id, input) =>
      openRawAt(token, "worktrees", id, input);
    const worktreeContents: MendWorktreesShape["worktreeContents"] = (token, id, question) =>
      contentsAt(token, "worktrees", id, question);
    const writeWorktreeFile: MendWorktreesShape["writeWorktreeFile"] = (token, id, input) =>
      answered(
        command(
          "PUT /api/worktrees/:id/contents",
          `/api/worktrees/${encodeURIComponent(id)}/contents`,
          token,
          input,
          Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String })),
          "PUT",
        ),
        "PUT /api/worktrees/:id/contents",
      );
    const createWorktree = (deviceToken: string, projectId: string, input: MendNewWorktree) =>
      answered(
        command(
          "POST /api/projects/:id/worktrees",
          `/api/projects/${encodeURIComponent(projectId)}/worktrees`,
          deviceToken,
          input,
          decodeWorktreeCheckout,
        ),
        "POST /api/projects/:id/worktrees",
      );
    const joinWorktree = (
      deviceToken: string,
      worktreeId: string,
      input: { readonly harness: string; readonly label: string | null },
    ) =>
      answered(
        command(
          "POST /api/worktrees/:id/sessions",
          `/api/worktrees/${encodeURIComponent(worktreeId)}/sessions`,
          deviceToken,
          { ...input, mode: "protocol" },
          decodeSession,
        ),
        "POST /api/worktrees/:id/sessions",
      );
    const findLocalWorktree = (deviceToken: string, projectId: string) =>
      read(
        "GET /api/projects/:id/local-worktree",
        `/api/projects/${encodeURIComponent(projectId)}/local-worktree`,
        deviceToken,
        decodeLocalWorktreeOrNull,
      );
    const startLocalWorktree = (deviceToken: string, projectId: string) =>
      answered(
        command(
          "POST /api/projects/:id/local-worktree",
          `/api/projects/${encodeURIComponent(projectId)}/local-worktree`,
          deviceToken,
          {},
          decodeLocalWorktree,
        ),
        "POST /api/projects/:id/local-worktree",
      );

    return MendWorktrees.of({
      listWorktrees,
      worktreeBranches,
      changeWorktreeBranch,
      pullWorktree,
      commitWorktree,
      worktreeGitStatus,
      removeWorktree,
      worktreeCheckpoints,
      worktreeDiff,
      openRawFile,
      worktreeContents,
      writeWorktreeFile,
      createWorktree,
      joinWorktree,
      findLocalWorktree,
      startLocalWorktree,
    });
  });

export const MendWorktreesLive: Layer.Layer<MendWorktrees, never, MendHttp> = Layer.effect(MendWorktrees, makeMendWorktrees);

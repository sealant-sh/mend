import { PgClient } from "@effect/sql-pg";
import {
  WorkspaceImage,
  type ProjectId,
  type SealantWorkspaceId,
  type SessionId,
  type Sha,
  type WorktreeId,
} from "@mend/domain";
import {
  type BoatKeyChoice,
  HotWorkspace,
  HotWorkspaceEnvironment,
  SessionDotfiles,
  type SessionExtraMount,
  type RemoteSsh,
  type SessionReferenceMount,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import { hotWorkspaces } from "../schema/workbench.ts";

export interface NewHotWorkspace {
  readonly id: SessionId;
  readonly projectId: ProjectId;
  /** Always null since standby workspaces (ADR-0001): the claiming session brings its own worktree. */
  readonly worktreeId: WorktreeId | null;
  readonly ownerUserId: string;
  readonly fingerprint: string;
  /** The layout the standby boots in (`HotWorkspace.harnessLayout`). */
  readonly harnessLayout: HotWorkspace["harnessLayout"];
  readonly worktree: string | null;
  readonly branch: string | null;
  readonly baseSha: HotWorkspace["baseSha"];
}

/** What prewarm observed once the workspace was live — stamped onto the claiming session. */
export interface HotWorkspaceStamps {
  readonly sealantWorkspaceId: SealantWorkspaceId;
  readonly workspaceImage: WorkspaceImage;
  readonly dotfiles: SessionDotfiles;
  /** Which Boat key the standby was created on; null off Boat. */
  readonly boatKey: BoatKeyChoice | null;
  readonly environment: HotWorkspaceEnvironment;
  readonly referenceMounts: ReadonlyArray<SessionReferenceMount>;
  readonly extraMounts: ReadonlyArray<SessionExtraMount>;
  /** Who Remote-SSH into it runs as, as its create decided (`HotWorkspace.remoteSsh`). */
  readonly remoteSsh: RemoteSsh;
}

/** The pool of pre-provisioned session skeletons (hot sessions). */
export class HotWorkspacesRepo extends Context.Service<
  HotWorkspacesRepo,
  {
    /** Insert a `warming` row before any provisioning side effect, so recovery can drain it. */
    readonly create: (entry: NewHotWorkspace) => Effect.Effect<HotWorkspace>;
    readonly byId: (id: SessionId) => Effect.Effect<HotWorkspace | null>;
    readonly listForProject: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<HotWorkspace>>;
    /**
     * Every standby, a removed project's included: the sweep drains those (their project reads
     * as gone), retrying until each is.
     */
    readonly listAll: () => Effect.Effect<ReadonlyArray<HotWorkspace>>;
    readonly setReady: (id: SessionId, stamps: HotWorkspaceStamps) => Effect.Effect<void>;
    /** Capture mode: the base the standby's plan was prepared from (`hot-pool.ts`). */
    readonly setBaseSha: (id: SessionId, baseSha: Sha) => Effect.Effect<void>;
    readonly setFailed: (id: SessionId, error: string) => Effect.Effect<void>;
    /**
     * Takes an unclaimed entry out of the pool for good, as `failed` with `error`, in one
     * statement: no claim can take it afterwards. False when it is claimed (a session's now) or
     * gone.
     */
    readonly retire: (id: SessionId, error: string) => Effect.Effect<boolean>;
    /**
     * Atomically pop the oldest `ready` entry of this owner matching the project's CURRENT
     * fingerprint for them — `FOR UPDATE SKIP LOCKED` inside one statement, so concurrent
     * provisions never double-claim. Null when nothing matches (the cold path).
     */
    readonly claim: (
      projectId: ProjectId,
      fingerprint: string,
      ownerUserId: string,
    ) => Effect.Effect<HotWorkspace | null>;
    readonly remove: (id: SessionId) => Effect.Effect<void>;
  }
>()("@mend/db/repos/HotWorkspacesRepo") {
  static readonly layer: Layer.Layer<HotWorkspacesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(
      HotWorkspacesRepo,
      Effect.gen(function* () {
        const db = yield* MendDB;
        const pg = yield* PgClient.PgClient;

        /**
         * The project's ready workspaces moved: one was warmed, became ready, failed, was claimed or
         * dropped. What each person is shown is read again, their own only.
         */
        const announce = (rows: ReadonlyArray<{ readonly projectId: ProjectId }>) =>
          Effect.forEach(
            new Set(rows.map((row) => row.projectId)),
            (projectId) => notifyEvent(pg, { type: "hot-workspaces", projectId }),
            { discard: true },
          );
        const moved = { projectId: hotWorkspaces.projectId };

        const create = Effect.fnUntraced(function* (entry: NewHotWorkspace) {
          const [row] = yield* db
            .insert(hotWorkspaces)
            .values(entry)
            .returning()
            .pipe(Effect.orDie);
          if (row === undefined)
            return yield* Effect.die(new Error("hot workspace insert returned no row"));
          yield* announce([row]);
          return toHotWorkspace(row);
        });

        const byId = Effect.fnUntraced(function* (id: SessionId) {
          const [row] = yield* db
            .select()
            .from(hotWorkspaces)
            .where(eq(hotWorkspaces.id, id))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toHotWorkspace(row);
        });

        const listForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
          const rows = yield* db
            .select()
            .from(hotWorkspaces)
            .where(eq(hotWorkspaces.projectId, projectId))
            .orderBy(asc(hotWorkspaces.createdAt))
            .pipe(Effect.orDie);
          return rows.map(toHotWorkspace);
        });

        const listAll = Effect.fnUntraced(function* () {
          const rows = yield* db
            .select()
            .from(hotWorkspaces)
            .orderBy(asc(hotWorkspaces.createdAt))
            .pipe(Effect.orDie);
          return rows.map(toHotWorkspace);
        });

        const setReady = Effect.fnUntraced(function* (id: SessionId, stamps: HotWorkspaceStamps) {
          const rows = yield* db
            .update(hotWorkspaces)
            .set({ ...stamps, status: "ready", error: null, updatedAt: yield* DateTime.nowAsDate })
            .where(eq(hotWorkspaces.id, id))
            .returning(moved)
            .pipe(Effect.orDie);
          yield* announce(rows);
        });

        const setBaseSha = Effect.fnUntraced(function* (id: SessionId, baseSha: Sha) {
          yield* db
            .update(hotWorkspaces)
            .set({ baseSha, updatedAt: yield* DateTime.nowAsDate })
            .where(eq(hotWorkspaces.id, id))
            .pipe(Effect.orDie);
        });

        const setFailed = Effect.fnUntraced(function* (id: SessionId, error: string) {
          const rows = yield* db
            .update(hotWorkspaces)
            .set({ status: "failed", error, updatedAt: yield* DateTime.nowAsDate })
            .where(eq(hotWorkspaces.id, id))
            .returning(moved)
            .pipe(Effect.orDie);
          yield* announce(rows);
        });

        const retire = Effect.fnUntraced(function* (id: SessionId, error: string) {
          const rows = yield* db
            .update(hotWorkspaces)
            .set({ status: "failed", error, updatedAt: yield* DateTime.nowAsDate })
            .where(and(eq(hotWorkspaces.id, id), ne(hotWorkspaces.status, "claimed")))
            .returning(moved)
            .pipe(Effect.orDie);
          yield* announce(rows);
          return rows.length > 0;
        });

        const claim = Effect.fnUntraced(function* (
          projectId: ProjectId,
          fingerprint: string,
          ownerUserId: string,
        ) {
          // A skeleton was provisioned AS its owner (its workspace carries that user's connected
          // accounts), so only that owner's sessions may claim it (docs/SEALANT-IDENTITY.md).
          const oldestReady = db
            .select({ id: hotWorkspaces.id })
            .from(hotWorkspaces)
            .where(
              and(
                eq(hotWorkspaces.projectId, projectId),
                eq(hotWorkspaces.status, "ready"),
                eq(hotWorkspaces.fingerprint, fingerprint),
                eq(hotWorkspaces.ownerUserId, ownerUserId),
              ),
            )
            .orderBy(asc(hotWorkspaces.createdAt))
            .limit(1)
            .for("update", { skipLocked: true });
          const [row] = yield* db
            .update(hotWorkspaces)
            .set({ status: "claimed", updatedAt: yield* DateTime.nowAsDate })
            .where(inArray(hotWorkspaces.id, oldestReady))
            .returning()
            .pipe(Effect.orDie);
          if (row === undefined) return null;
          yield* announce([row]);
          return toHotWorkspace(row);
        });

        const remove = Effect.fnUntraced(function* (id: SessionId) {
          const rows = yield* db
            .delete(hotWorkspaces)
            .where(eq(hotWorkspaces.id, id))
            .returning(moved)
            .pipe(Effect.orDie);
          yield* announce(rows);
        });

        return {
          create,
          byId,
          listForProject,
          listAll,
          setReady,
          setBaseSha,
          setFailed,
          retire,
          claim,
          remove,
        };
      }),
    );
}

const decodeWorkspaceImage = Schema.decodeUnknownSync(WorkspaceImage);
const decodeDotfiles = Schema.decodeUnknownSync(SessionDotfiles);
const decodeEnvironment = Schema.decodeUnknownSync(HotWorkspaceEnvironment);

const toHotWorkspace = (row: typeof hotWorkspaces.$inferSelect): HotWorkspace =>
  new HotWorkspace({
    ...row,
    workspaceImage: row.workspaceImage === null ? null : decodeWorkspaceImage(row.workspaceImage),
    dotfiles: row.dotfiles === null ? null : decodeDotfiles(row.dotfiles),
    environment: row.environment === null ? null : decodeEnvironment(row.environment),
  });

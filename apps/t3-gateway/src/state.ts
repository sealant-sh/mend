import { randomUUID } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SpeedMode } from "@mend/domain/workbench";
import {
  SPEED_MODES,
  HistoryPosition,
  InteractionMode,
  TurnSelection,
} from "@mend/domain/workbench";
import {
  AuthClientMetadataDeviceType,
  AuthEnvironmentScope,
  AuthSessionId,
  OrchestrationMessageContext,
  EnvironmentId,
  ModelFavorites,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectScript,
  ProviderModelPreferences,
} from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { GatewayConfig } from "./config.ts";
import { MendTurnSteer } from "./mend-workbench.ts";
import {
  NO_MODEL_PREFERENCES,
  type KeptModelPreferences,
  type ModelPreferences,
} from "./model-preferences.ts";

/**
 * The gateway's own state (ADR 0012, "State"): one `node:sqlite` file it owns. Mend's records stay
 * in Mend; losing this file loses only the environment id, paired bearers and t3code-side ids.
 *
 * The file holds every paired person's Mend device token, usable as that person: the gateway calls
 * Mend with it when no client request is in flight (the event stream, device checks, queued sends
 * and relaunches), and after a restart a reconnecting socket carries only a ticket. A hash cannot
 * make those calls, and a key kept beside the file protects nothing the file's mode does not. So
 * only the gateway's own user may read it (`restrictStateFile`).
 */

/** One t3code client's bearer, and the Mend device token it stands for. */
export interface BearerSession {
  readonly sessionId: AuthSessionId;
  /** sha256 of the bearer; the bearer itself is never stored. */
  readonly tokenHash: string;
  /** The device token Mend returned when the pairing code was claimed; every Mend call uses it. */
  readonly deviceToken: string;
  readonly mendUser: { readonly id: string; readonly name: string; readonly email: string };
  readonly mendDeviceId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly client: {
    readonly label: string | null;
    readonly deviceType: AuthClientMetadataDeviceType;
    readonly os: string | null;
  };
  /** Epoch milliseconds. */
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface NextChoices {
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly speed?: SpeedMode | null;
}

/**
 * The t3code ids a gateway-sent turn carries (ADR 0012, "State"): the run id the gateway minted
 * when it queued the message, and the message id the t3code client sent it with. A client
 * reconciles its own message by that id, so the map outlives a gateway restart.
 */
export interface TurnIds {
  readonly sessionId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly messageId: string;
}

/**
 * What a launch named for its session's agent (`LaunchRequest` in @mend/api-contracts), kept so
 * every later launch of the thread names the same: a launch that never brought an agent up leaves
 * Mend nothing recorded to reuse.
 */
export const ThreadLaunchOptions = Schema.Struct({
  speed: Schema.optionalKey(Schema.Literals(SPEED_MODES)),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  permissionMode: Schema.optional(Schema.Literals(["bypass", "ask"])),
  interactionMode: Schema.optional(InteractionMode),
});
export type ThreadLaunchOptions = typeof ThreadLaunchOptions.Type;

/**
 * A thread a t3code client launched (`orchestration.launchThread`): the client's own thread id,
 * the Mend session that is it, the launch command (a retry of it is the same thread) and what the
 * launch named.
 */
export interface LaunchedThread {
  readonly threadId: string;
  readonly sessionId: string;
  readonly commandId: string;
  readonly options: ThreadLaunchOptions;
}

/** An image a t3code client attached to a message, as the state file keeps it (without its bytes). */
export interface StoredImage {
  readonly id: string;
  /** Empty until a signed upload is claimed by its first message. */
  readonly threadId: string;
  readonly messageId: string;
  readonly position: number;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** Where Mend last placed it, for which session and agent; null before it was ever placed. */
  readonly placement: ImagePlacement | null;
}

/**
 * Where Mend placed an image (`POST /api/sessions/:id/images`): in one session's workspace, while
 * one agent process ran there. Another session, or a new agent, places it again.
 */
export interface ImagePlacement {
  readonly sessionId: string;
  readonly processId: string;
  readonly path: string;
}

/**
 * A person's settle, snooze, pin and order of a thread, as t3code keeps them on its own threads:
 * ISO times, null where unset. Mend has none of them, so it is the person's view alone.
 */
export interface ThreadLifecycle {
  /** `settled` after a settle, `active` after an unsettle; null for neither. */
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: string | null;
  readonly unsettledAt: string | null;
  /** When the snooze ends; null while the thread is not snoozed. */
  readonly snoozedUntil: string | null;
  readonly snoozedAt: string | null;
  /** When the person last ended a snooze by hand, or by pinning: the quiet clock starts again. */
  readonly lastSnoozeWakeAt: string | null;
  readonly pinnedAt: string | null;
  readonly pinOrderKey: string | null;
  readonly activeOrderKey: string | null;
  readonly autoSettleDisabledAt: string | null;
}

/**
 * How a person's settle, snooze, pin or order command was answered, kept by its command id as
 * t3code's own server keeps a command receipt: a client sending the command again (a retry of one
 * it saw no answer to) gets the same answer, and the command is never applied twice.
 */
export interface LifecycleReceipt {
  readonly commandId: string;
  /** The session whose thread the command was for. */
  readonly sessionId: string;
  readonly answer:
    | { readonly _tag: "Applied"; readonly sequence: number }
    | { readonly _tag: "Refused"; readonly reason: string };
}

/** An image as a sent message carried it: the selection and the path its turn named. */
export interface SentImage {
  readonly imageId: string;
  readonly path: string;
}

export class GatewayStateError extends Schema.TaggedError<GatewayStateError>()(
  "GatewayStateError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The gateway's state file failed during ${this.operation}.`;
  }
}

// ─── Schema ──────────────────────────────────────────────────────────────────

/**
 * Migrations by `PRAGMA user_version`. Append only. t3code shows Mend's projects and sessions by
 * their Mend ids, except a thread a t3code client launched, which keeps the client's own id for
 * the person who launched it: `thread_ids` maps it to its session, per person, with the launch's
 * command and options (migration 4). Everyone else sees the session by its Mend id.
 * `project_ids` stays empty. `message_ids` and `run_ids` carry the ids of every turn a t3code
 * client sent, keyed by the Mend turn: a message id comes from the client, so it is never a key
 * across sessions, and a recorded turn is never replaced (migration 3). `pending_removals` keeps
 * each person's deleted sessions that Mend keeps until their workspace has stopped (migration 5).
 * `queued_messages` and `queue_holds` keep each person's queues (migration 6): a message names its
 * sender by bearer session, never by device token. `images` keeps the images a person attached
 * (migration 7), and a kept message names its images by id. `next_modes` keeps the permission mode
 * a person chose for a session's next launch (migration 8). `archived_threads` keeps the threads
 * a person archived in t3code (migration 9): Mend has no archive, so it is the person's view alone.
 * `thread_lifecycles` keeps the threads a person settled or snoozed in t3code (migration 10), the
 * same way. `thread_visits` keeps when a person last saw each thread (migration 11), what t3code's
 * unread marker reads, and `next_efforts` the reasoning effort a person chose for a session's next
 * launch (migration 12), as `next_modes` keeps the mode. `model_preferences` keeps a person's model
 * favorites, hidden models and model order (migration 13), and `next_models` the model a person
 * chose for a session's next launch, as `next_efforts` keeps the effort (migration 14).
 * `thread_lifecycles` gains a person's pin, pin order, Active order, auto-settle opt-out and last
 * snooze wake (migration 15).
 * Migration 16 adds `source-control:write` to every stored grant that holds the five scopes the
 * gateway granted while it withheld that one. Those pairings asked for t3code's standard set or
 * for the default grant, and lost the scope only because the gateway did not back it yet. A
 * pairing made after migration 16 that asks for exactly those five keeps them as asked, which a
 * rule applied on every read could not tell apart.
 * A kept launch's opening message names the new worktree it waits for and whether preparing that
 * worktree failed, and `queue_preparations` keeps a session's worktree preparation with the shell
 * its setup script runs in (migration 17), so a restart keeps t3code's retry and the retry can stop
 * that shell. `project_scripts` keeps the project actions a person saved in t3code (migration 17):
 * the only setup scripts the gateway runs.
 * `thread_lifecycles` gained the id of the client command that last changed each row (migration 18),
 * which kept only the latest: an older command sent again after a newer one applied again.
 * `lifecycle_receipts` replaces it (migration 19): how each of a person's settle, snooze, pin and
 * order commands was answered, by command id, kept as t3code keeps its command receipts and let go
 * of with the thread.
 */
export const MIGRATIONS: ReadonlyArray<string> = [
  `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE bearer_sessions (
    session_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    device_token TEXT NOT NULL,
    mend_user_id TEXT NOT NULL,
    mend_user_name TEXT NOT NULL,
    mend_user_email TEXT NOT NULL,
    mend_device_id TEXT NOT NULL,
    scopes TEXT NOT NULL,
    client_label TEXT,
    client_device_type TEXT NOT NULL,
    client_os TEXT,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE TABLE project_ids (
    project_id TEXT PRIMARY KEY,
    mend_project_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE thread_ids (
    thread_id TEXT PRIMARY KEY,
    mend_session_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE message_ids (
    message_id TEXT PRIMARY KEY,
    mend_session_id TEXT NOT NULL,
    mend_ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (mend_session_id, mend_ref)
  );
  `,
  `
  CREATE TABLE run_ids (
    run_id TEXT PRIMARY KEY,
    mend_session_id TEXT NOT NULL,
    mend_turn_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE message_ids_by_turn (
    mend_session_id TEXT NOT NULL,
    mend_ref TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (mend_session_id, mend_ref)
  );
  INSERT OR IGNORE INTO message_ids_by_turn (mend_session_id, mend_ref, message_id, created_at)
    SELECT mend_session_id, mend_ref, message_id, created_at FROM message_ids;
  DROP TABLE message_ids;
  ALTER TABLE message_ids_by_turn RENAME TO message_ids;
  `,
  `
  DROP TABLE thread_ids;
  CREATE TABLE thread_ids (
    mend_user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    launch_options TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (mend_user_id, thread_id),
    UNIQUE (mend_user_id, mend_session_id),
    UNIQUE (mend_user_id, command_id)
  );
  `,
  `
  CREATE TABLE pending_removals (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE queued_messages (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    text TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    sender_session_id TEXT NOT NULL,
    state TEXT NOT NULL,
    error TEXT,
    launches INTEGER NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id, position)
  );
  CREATE TABLE queue_holds (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE images (
    image_id TEXT PRIMARY KEY,
    mend_user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    placed_session_id TEXT,
    placed_process_id TEXT,
    mend_path TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX images_by_person ON images (mend_user_id, message_id);
  CREATE TABLE sent_images (
    mend_user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    image_id TEXT NOT NULL,
    mend_path TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, message_id, position)
  );
  CREATE INDEX sent_images_by_image ON sent_images (image_id);
  ALTER TABLE queued_messages ADD COLUMN image_ids TEXT NOT NULL DEFAULT '[]';
  `,
  `
  CREATE TABLE next_modes (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE archived_threads (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    archived_at TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE thread_lifecycles (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    settled_override TEXT,
    settled_at TEXT,
    unsettled_at TEXT,
    snoozed_until TEXT,
    snoozed_at TEXT,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE thread_visits (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    last_visited_at TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE next_efforts (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    effort TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  CREATE TABLE model_preferences (
    mend_user_id TEXT PRIMARY KEY,
    favorites TEXT,
    provider_model_preferences TEXT,
    version INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE next_models (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  ALTER TABLE thread_lifecycles ADD COLUMN pinned_at TEXT;
  ALTER TABLE thread_lifecycles ADD COLUMN pin_order_key TEXT;
  ALTER TABLE thread_lifecycles ADD COLUMN active_order_key TEXT;
  ALTER TABLE thread_lifecycles ADD COLUMN auto_settle_disabled_at TEXT;
  ALTER TABLE thread_lifecycles ADD COLUMN last_snooze_wake_at TEXT;
  `,
  `
  UPDATE bearer_sessions
  SET scopes = json_insert(scopes, '$[#]', 'source-control:write')
  WHERE NOT EXISTS (
      SELECT 1 FROM json_each(bearer_sessions.scopes) WHERE value = 'source-control:write'
    )
    AND (
      SELECT count(DISTINCT value) FROM json_each(bearer_sessions.scopes)
      WHERE value IN ('orchestration:read', 'orchestration:operate', 'terminal:read',
                      'terminal:operate', 'filesystem:read')
    ) = 5;
  `,
  `
  ALTER TABLE queued_messages ADD COLUMN workspace_preparation TEXT;
  ALTER TABLE queued_messages ADD COLUMN preparation_failed INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE queue_preparations (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    setup_process_id TEXT,
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  CREATE TABLE project_scripts (
    mend_user_id TEXT NOT NULL,
    mend_project_id TEXT NOT NULL,
    scripts TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_project_id)
  );
  `,
  `
  ALTER TABLE thread_lifecycles ADD COLUMN last_command_id TEXT;
  `,
  `
  ALTER TABLE thread_lifecycles DROP COLUMN last_command_id;
  CREATE TABLE lifecycle_receipts (
    mend_user_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    sequence INTEGER,
    refusal TEXT,
    PRIMARY KEY (mend_user_id, command_id),
    CHECK ((sequence IS NULL) <> (refusal IS NULL))
  );
  CREATE INDEX lifecycle_receipts_by_session ON lifecycle_receipts (mend_user_id, mend_session_id);
  `,
  `
  CREATE TABLE steer_messages (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    client_steer_id TEXT NOT NULL,
    sender_session_id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id, client_steer_id)
  );
  CREATE TABLE sent_steers (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    client_steer_id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (mend_user_id, mend_session_id, client_steer_id)
  );
  `,
  `ALTER TABLE queued_messages ADD COLUMN selection TEXT;`,
  `CREATE TABLE thread_pull_requests (mend_user_id TEXT NOT NULL, mend_session_id TEXT NOT NULL, links TEXT NOT NULL, PRIMARY KEY (mend_user_id, mend_session_id))`,
  `
  CREATE TABLE next_speeds (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    speed TEXT NOT NULL CHECK (speed IN ('standard', 'fast')),
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  `,
  `
  UPDATE bearer_sessions
  SET scopes = json_insert(scopes, '$[#]', 'filesystem:write')
  WHERE (
      SELECT count(DISTINCT value) FROM json_each(bearer_sessions.scopes)
    ) = 6
    AND NOT EXISTS (
      SELECT 1 FROM json_each(bearer_sessions.scopes)
      WHERE value NOT IN ('orchestration:read', 'orchestration:operate', 'terminal:read',
                          'terminal:operate', 'source-control:write', 'filesystem:read')
    );
  `,
  // Standard pairings gain the Usage panel once. Later custom grants stay as requested.
  `
  UPDATE bearer_sessions
  SET scopes = json_insert(scopes, '$[#]', 'diagnostics:read')
  WHERE NOT EXISTS (
      SELECT 1 FROM json_each(bearer_sessions.scopes) WHERE value = 'diagnostics:read'
    )
    AND (
      SELECT count(DISTINCT value) FROM json_each(bearer_sessions.scopes)
      WHERE value IN ('orchestration:read', 'orchestration:operate', 'terminal:read',
                      'terminal:operate', 'source-control:write', 'filesystem:read', 'filesystem:write')
    ) = 7;
  `,
  // Personal settings follow the existing standard grant, including diagnostics. Narrow grants stay narrow.
  `
  CREATE TABLE person_settings (
    mend_user_id TEXT PRIMARY KEY NOT NULL,
    configuration TEXT NOT NULL,
    version INTEGER NOT NULL
  );
  UPDATE bearer_sessions
  SET scopes = json_insert(scopes, '$[#]', 'settings:write')
  WHERE NOT EXISTS (
    SELECT 1 FROM json_each(bearer_sessions.scopes) WHERE value = 'settings:write'
  ) AND (
    SELECT count(DISTINCT value) FROM json_each(bearer_sessions.scopes)
    WHERE value IN ('orchestration:read', 'orchestration:operate', 'diagnostics:read',
                    'terminal:read', 'terminal:operate', 'source-control:write', 'filesystem:read', 'filesystem:write')
  ) = 8;
  `,
  // Only the preceding complete standard grant gains account controls. Later narrow grants stay narrow.
  `
  UPDATE bearer_sessions
  SET scopes = json_insert(scopes, '$[#]', 'providers:manage')
  WHERE NOT EXISTS (
    SELECT 1 FROM json_each(bearer_sessions.scopes) WHERE value = 'providers:manage'
  ) AND (
    SELECT count(DISTINCT value) FROM json_each(bearer_sessions.scopes)
    WHERE value IN ('orchestration:read', 'orchestration:operate', 'diagnostics:read',
                    'settings:write', 'terminal:read', 'terminal:operate',
                    'source-control:write', 'filesystem:read', 'filesystem:write')
  ) = 9;
  `,
  `
  ALTER TABLE next_speeds RENAME TO previous_speeds;
  CREATE TABLE next_speeds (
    mend_user_id TEXT NOT NULL,
    mend_session_id TEXT NOT NULL,
    speed TEXT NOT NULL CHECK (speed IN ('standard', 'fast', 'ultrafast')),
    PRIMARY KEY (mend_user_id, mend_session_id)
  );
  INSERT INTO next_speeds SELECT mend_user_id,mend_session_id,speed FROM previous_speeds;
  DROP TABLE previous_speeds;
  `,
];

/** The gateway's sequence high-water mark in `meta` (`reserveSequences`). */
export const SEQUENCE_HIGH = "sequence_high";

export const UserVersionRow = Schema.Struct({ user_version: Schema.Number });
export const MetaRow = Schema.Struct({ value: Schema.String });
export const Scopes = Schema.fromJsonString(Schema.Array(AuthEnvironmentScope));
export const SessionRow = Schema.Struct({
  session_id: AuthSessionId,
  token_hash: Schema.String,
  device_token: Schema.String,
  mend_user_id: Schema.String,
  mend_user_name: Schema.String,
  mend_user_email: Schema.String,
  mend_device_id: Schema.String,
  scopes: Scopes,
  client_label: Schema.NullOr(Schema.String),
  client_device_type: AuthClientMetadataDeviceType,
  client_os: Schema.NullOr(Schema.String),
  issued_at: Schema.Number,
  expires_at: Schema.Number,
  revoked_at: Schema.NullOr(Schema.Number),
});
export const decodeSessionRow = Schema.decodeUnknownEffect(SessionRow);
export const TurnIdsRow = Schema.Struct({
  session_id: Schema.String,
  turn_id: Schema.String,
  run_id: Schema.String,
  message_id: Schema.String,
});
export const decodeTurnIdsRows = Schema.decodeUnknownEffect(Schema.Array(TurnIdsRow));
export const encodeScopes = Schema.encodeSync(Scopes);
export const LaunchOptionsJson = Schema.fromJsonString(ThreadLaunchOptions);
export const encodeLaunchOptions = Schema.encodeSync(LaunchOptionsJson);
export const ThreadRow = Schema.Struct({
  thread_id: Schema.String,
  mend_session_id: Schema.String,
  command_id: Schema.String,
  launch_options: LaunchOptionsJson,
});
export const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(ThreadRow));
export const RemovalRow = Schema.Struct({ mend_session_id: Schema.String });
export const decodeRemovalRows = Schema.decodeUnknownEffect(Schema.Array(RemovalRow));
export const StoredSteer = Schema.Struct({
  historyPosition: Schema.optionalKey(Schema.NullOr(HistoryPosition)),
  selection: Schema.optionalKey(Schema.NullOr(TurnSelection)),
  clientSteerId: Schema.String.check(Schema.isUUID()),
  messageId: Schema.String,
  runId: Schema.String,
  targetTurnId: Schema.String,
  targetRunId: Schema.String,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  imageIds: Schema.Array(Schema.String),
  requestedAt: Schema.String,
  sender: Schema.String,
  author: Schema.String,
  intent: Schema.Literals(["steer", "promoted_queued_to_steer"]),
  promotion: Schema.NullOr(
    Schema.Struct({
      successors: Schema.Array(Schema.String),
      entry: Schema.Struct({
        selection: Schema.optionalKey(Schema.NullOr(TurnSelection)),
        runId: Schema.String,
        messageId: Schema.String,
        text: Schema.String,
        context: Schema.optional(OrchestrationMessageContext),
        requestedAt: Schema.String,
        sender: Schema.String,
        state: Schema.Literal("queued"),
        error: Schema.NullOr(Schema.String),
        launches: Schema.Number,
        imageIds: Schema.Array(Schema.String),
        workspacePreparation: Schema.Null,
        preparationFailed: Schema.Boolean,
      }),
    }),
  ),
  phase: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("preparing") }),
    Schema.Struct({
      kind: Schema.Literal("posting"),
      input: Schema.String,
      images: Schema.Array(Schema.Struct({ imageId: Schema.String, path: Schema.String })),
      processId: Schema.NullOr(Schema.String),
      unconfirmed: Schema.Int,
    }),
    Schema.Struct({
      kind: Schema.Literal("observed"),
      input: Schema.String,
      images: Schema.Array(Schema.Struct({ imageId: Schema.String, path: Schema.String })),
      processId: Schema.NullOr(Schema.String),
      receipt: MendTurnSteer,
    }),
  ]),
});
export const SentSteerRecord = Schema.Struct({
  selection: Schema.optionalKey(Schema.NullOr(TurnSelection)),
  clientSteerId: Schema.String,
  messageId: Schema.String,
  runId: Schema.String,
  targetTurnId: Schema.String,
  targetRunId: Schema.String,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  imageIds: Schema.Array(Schema.String),
  intent: Schema.Literals(["steer", "promoted_queued_to_steer"]),
  requestedAt: Schema.String,
  outcome: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("sent") }),
    Schema.Struct({ kind: Schema.Literal("queued"), turnId: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("failed"),
      reason: Schema.String,
      uncertain: Schema.Boolean,
    }),
    Schema.Struct({ kind: Schema.Literal("returned") }),
  ]),
  withdrawnTurnId: Schema.optionalKey(Schema.String),
});
export const decodeSentSteerRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      mend_session_id: Schema.String,
      record: Schema.fromJsonString(SentSteerRecord),
    }),
  ),
);
export const decodeSteerRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      mend_session_id: Schema.String,
      record: Schema.fromJsonString(StoredSteer),
      device_token: Schema.NullOr(Schema.String),
    }),
  ),
);

export const QueueSelection = Schema.Struct({
  context: Schema.optional(OrchestrationMessageContext),
  selection: Schema.NullOr(TurnSelection),
  historyHeld: Schema.Boolean,
  post: Schema.NullOr(
    Schema.Struct({
      id: Schema.String.check(Schema.isUUID()),
      position: HistoryPosition,
      input: Schema.NullOr(Schema.String),
      images: Schema.Array(Schema.Struct({ imageId: Schema.String, path: Schema.String })),
      uncertain: Schema.Boolean,
      afterOrdinal: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
});
export const queueSelectionOf = (value: unknown) => {
  const modern = Schema.decodeUnknownResult(QueueSelection)(value);
  if (Result.isSuccess(modern)) return modern.success;
  const legacy = Schema.decodeUnknownResult(TurnSelection)(value);
  return {
    selection: Result.isSuccess(legacy) ? legacy.success : null,
    post: null,
    historyHeld: true,
  };
};
export const QueuedRow = Schema.Struct({
  selection: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
  mend_session_id: Schema.String,
  run_id: Schema.String,
  message_id: Schema.String,
  text: Schema.String,
  requested_at: Schema.String,
  sender_session_id: Schema.String,
  state: Schema.Literals(["preparing", "queued", "launching", "sending", "failed", "cancelled"]),
  error: Schema.NullOr(Schema.String),
  launches: Schema.Number,
  image_ids: Schema.fromJsonString(Schema.Array(Schema.String)),
  workspace_preparation: Schema.NullOr(
    Schema.fromJsonString(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  ),
  preparation_failed: Schema.Number,
  /** The sender's device token while their bearer is live; null once revoked or gone. */
  device_token: Schema.NullOr(Schema.String),
});
export const decodeQueuedRows = Schema.decodeUnknownEffect(Schema.Array(QueuedRow));
export const HoldRow = Schema.Struct({ mend_session_id: Schema.String });
export const decodeHoldRows = Schema.decodeUnknownEffect(Schema.Array(HoldRow));
export const PreparationRow = Schema.Struct({
  mend_session_id: Schema.String,
  status: Schema.Literals(["running", "failed", "cancelled"]),
  setup_process_id: Schema.NullOr(Schema.String),
});
export const decodePreparationRows = Schema.decodeUnknownEffect(Schema.Array(PreparationRow));
export const ProjectScriptsRow = Schema.Struct({
  mend_project_id: Schema.String,
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
});
export const decodeProjectScriptsRows = Schema.decodeUnknownEffect(Schema.Array(ProjectScriptsRow));
export const encodeProjectScripts = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
export const decodeSessionRows = Schema.decodeUnknownEffect(Schema.Array(SessionRow));
export const encodeImageIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const encodeWorkspacePreparation = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2ThreadLaunchWorkspaceStrategy),
);
export const ImageRow = Schema.Struct({
  image_id: Schema.String,
  thread_id: Schema.String,
  message_id: Schema.String,
  position: Schema.Number,
  name: Schema.String,
  mime_type: Schema.String,
  size_bytes: Schema.Number,
  placed_session_id: Schema.NullOr(Schema.String),
  placed_process_id: Schema.NullOr(Schema.String),
  mend_path: Schema.NullOr(Schema.String),
});
export const decodeImageRows = Schema.decodeUnknownEffect(Schema.Array(ImageRow));
export const ModeRow = Schema.Struct({
  mend_session_id: Schema.String,
  permission_mode: Schema.Literals(["bypass", "ask"]),
});
export const decodeModeRows = Schema.decodeUnknownEffect(Schema.Array(ModeRow));
export const ArchivedRow = Schema.Struct({
  mend_session_id: Schema.String,
  archived_at: Schema.String,
});
export const decodeArchivedRows = Schema.decodeUnknownEffect(Schema.Array(ArchivedRow));
export const VisitedRow = Schema.Struct({
  mend_session_id: Schema.String,
  last_visited_at: Schema.String,
});
export const decodeVisitedRows = Schema.decodeUnknownEffect(Schema.Array(VisitedRow));
export const EffortRow = Schema.Struct({ mend_session_id: Schema.String, effort: Schema.String });
export const decodeEffortRows = Schema.decodeUnknownEffect(Schema.Array(EffortRow));
export const SpeedRow = Schema.Struct({
  mend_session_id: Schema.String,
  speed: Schema.Literals(SPEED_MODES),
});
export const decodeSpeedRows = Schema.decodeUnknownEffect(Schema.Array(SpeedRow));
export const ModelRow = Schema.Struct({ mend_session_id: Schema.String, model: Schema.String });
export const decodeModelRows = Schema.decodeUnknownEffect(Schema.Array(ModelRow));
export const LifecycleRow = Schema.Struct({
  mend_session_id: Schema.String,
  settled_override: Schema.NullOr(Schema.Literals(["settled", "active"])),
  settled_at: Schema.NullOr(Schema.String),
  unsettled_at: Schema.NullOr(Schema.String),
  snoozed_until: Schema.NullOr(Schema.String),
  snoozed_at: Schema.NullOr(Schema.String),
  pinned_at: Schema.NullOr(Schema.String),
  pin_order_key: Schema.NullOr(Schema.String),
  active_order_key: Schema.NullOr(Schema.String),
  auto_settle_disabled_at: Schema.NullOr(Schema.String),
  last_snooze_wake_at: Schema.NullOr(Schema.String),
});
export const decodeLifecycleRows = Schema.decodeUnknownEffect(Schema.Array(LifecycleRow));
export const LifecycleReceiptRow = Schema.Union([
  Schema.Struct({
    command_id: Schema.String,
    mend_session_id: Schema.String,
    sequence: Schema.Number,
    refusal: Schema.Null,
  }),
  Schema.Struct({
    command_id: Schema.String,
    mend_session_id: Schema.String,
    sequence: Schema.Null,
    refusal: Schema.String,
  }),
]);
export const decodeLifecycleReceiptRow = Schema.decodeUnknownEffect(LifecycleReceiptRow);
export const ModelPreferencesRow = Schema.Struct({
  favorites: Schema.NullOr(Schema.fromJsonString(ModelFavorites)),
  provider_model_preferences: Schema.NullOr(Schema.fromJsonString(ProviderModelPreferences)),
});
export const decodeModelPreferencesRow = Schema.decodeUnknownResult(ModelPreferencesRow);
export const decodeModelPreferencesVersion = Schema.decodeUnknownSync(
  Schema.Struct({ version: Schema.Number }),
);
export const encodeModelPreferencesRow = Schema.encodeSync(ModelPreferencesRow);
export interface ModelPreferencesRead {
  readonly version: number;
  readonly kept: Result.Result<ModelPreferences, Schema.SchemaError>;
}
export const keptOrNone = (
  mendUserId: string,
  { version, kept }: ModelPreferencesRead,
): Effect.Effect<KeptModelPreferences> =>
  Result.isSuccess(kept)
    ? Effect.succeed({ version, preferences: kept.success })
    : Effect.logWarning("t3 gateway set aside model preferences it can no longer read", {
        mendUserId,
        cause: kept.failure,
      }).pipe(Effect.as({ version, preferences: NO_MODEL_PREFERENCES }));
export const ImageBytesRow = Schema.Struct({ ...ImageRow.fields, bytes: Schema.Uint8Array });
export const decodeImageBytesRow = Schema.decodeUnknownEffect(ImageBytesRow);
export const storedImageOf = (row: typeof ImageRow.Type): StoredImage => ({
  id: row.image_id,
  threadId: row.thread_id,
  messageId: row.message_id,
  position: row.position,
  name: row.name,
  mimeType: row.mime_type,
  sizeBytes: row.size_bytes,
  placement:
    row.placed_session_id === null || row.placed_process_id === null || row.mend_path === null
      ? null
      : { sessionId: row.placed_session_id, processId: row.placed_process_id, path: row.mend_path },
});
export const SentImageRow = Schema.Struct({
  message_id: Schema.String,
  image_id: Schema.String,
  mend_path: Schema.String,
});
export const decodeSentImageRows = Schema.decodeUnknownEffect(Schema.Array(SentImageRow));
export const ImageIdRow = Schema.Struct({ image_id: Schema.String });
export const decodeImageIdRows = Schema.decodeUnknownEffect(Schema.Array(ImageIdRow));

export const toBearerSession = (decoded: typeof SessionRow.Type): BearerSession => ({
  sessionId: decoded.session_id,
  tokenHash: decoded.token_hash,
  deviceToken: decoded.device_token,
  mendUser: {
    id: decoded.mend_user_id,
    name: decoded.mend_user_name,
    email: decoded.mend_user_email,
  },
  mendDeviceId: decoded.mend_device_id,
  scopes: decoded.scopes,
  client: {
    label: decoded.client_label,
    deviceType: decoded.client_device_type,
    os: decoded.client_os,
  },
  issuedAt: decoded.issued_at,
  expiresAt: decoded.expires_at,
  revokedAt: decoded.revoked_at,
});

export const migrate = (database: DatabaseSync): void => {
  const row = Schema.decodeUnknownSync(UserVersionRow)(
    database.prepare("PRAGMA user_version").get(),
  );
  for (let version = row.user_version; version < MIGRATIONS.length; version++) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) break;
    database.exec("BEGIN");
    try {
      database.exec(migration);
      database.exec(`PRAGMA user_version = ${version + 1}`);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
};

export const ensureEnvironmentId = (database: DatabaseSync): string => {
  database
    .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('environment_id', ?)")
    .run(randomUUID());
  return Schema.decodeUnknownSync(MetaRow)(
    database.prepare("SELECT value FROM meta WHERE key = 'environment_id'").get(),
  ).value;
};

/**
 * The state file 0600, before SQLite opens it, and a directory the gateway creates 0700. A file an
 * older gateway created with the umask's mode is narrowed on open, and so are SQLite's `-wal` and
 * `-shm` beside it (SQLite creates those with the database file's mode). An existing directory is
 * left as it is: `MEND_T3_GATEWAY_STATE_PATH` may name a directory others use.
 */
export const restrictStateFile = async (path: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await (await open(path, "a", 0o600)).close();
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    await chmod(file, 0o600).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
  }
};

export const contextPrefix = (actorId: string) => `message-context:${encodeURIComponent(actorId)}:`;
export const contextKey = (actorId: string, sessionId: string) =>
  `${contextPrefix(actorId)}${encodeURIComponent(sessionId)}`;

export const planningPrefix = (actorId: string) => `planning:v1:${encodeURIComponent(actorId)}:`;
export const planningKey = (actorId: string, sessionId: string) =>
  `${planningPrefix(actorId)}${encodeURIComponent(sessionId)}`;

/**
 * The state file, open and migrated: the one SQLite handle every state service reads and writes,
 * with the steps they share. Closed with the scope that opened it.
 */
export interface GatewayDatabaseShape {
  readonly database: DatabaseSync;
  /** Generated once, on the first start, and kept: a client keys its saved environment by it. */
  readonly environmentId: EnvironmentId;
  readonly run: <A>(operation: string, f: () => A) => Effect.Effect<A, GatewayStateError>;
  readonly transaction: <A>(operation: string, f: () => A) => Effect.Effect<A, GatewayStateError>;
  readonly decoded: <A>(
    operation: string,
    decode: (rows: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) => (rows: unknown) => Effect.Effect<A, GatewayStateError>;
  readonly writeLifecycleReceipt: (mendUserId: string, receipt: LifecycleReceipt) => void;
}

export class GatewayDatabase extends Context.Service<GatewayDatabase, GatewayDatabaseShape>()(
  "@mend/t3-gateway/GatewayDatabase",
) {
  /** The state file at the configured path. */
  static readonly layer: Layer.Layer<GatewayDatabase, GatewayStateError, GatewayConfig> =
    Layer.effect(
      GatewayDatabase,
      Effect.gen(function* () {
        const config = yield* GatewayConfig;
        return yield* openGatewayDatabase(config.statePath);
      }),
    );
}

/** Opens (or creates) the state file at `path`, migrated, and closes it with the scope. */
export const openGatewayDatabase = (
  path: string,
): Effect.Effect<GatewayDatabaseShape, GatewayStateError, Scope.Scope> =>
  Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          if (path !== ":memory:") await restrictStateFile(path);
          const opened = new DatabaseSync(path);
          opened.exec("PRAGMA journal_mode = WAL");
          opened.exec("PRAGMA foreign_keys = ON");
          return opened;
        },
        catch: (cause) => new GatewayStateError({ operation: "open", cause }),
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    const environmentId = yield* Effect.try({
      try: () => {
        migrate(database);
        return EnvironmentId.make(ensureEnvironmentId(database));
      },
      catch: (cause) => new GatewayStateError({ operation: "migrate", cause }),
    });
    const run = <A>(operation: string, f: () => A): Effect.Effect<A, GatewayStateError> =>
      Effect.try({ try: f, catch: (cause) => new GatewayStateError({ operation, cause }) });
    const transaction = <A>(operation: string, f: () => A) =>
      run(operation, () => {
        database.exec("BEGIN");
        try {
          const result = f();
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      });
    const decoded =
      <A>(operation: string, decode: (rows: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
      (rows: unknown) =>
        decode(rows).pipe(Effect.mapError((cause) => new GatewayStateError({ operation, cause })));
    const writeLifecycleReceipt = (mendUserId: string, receipt: LifecycleReceipt) => {
      database
        .prepare(
          `INSERT OR REPLACE INTO lifecycle_receipts
            (mend_user_id, command_id, mend_session_id, sequence, refusal)
            VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          mendUserId,
          receipt.commandId,
          receipt.sessionId,
          receipt.answer._tag === "Applied" ? receipt.answer.sequence : null,
          receipt.answer._tag === "Refused" ? receipt.answer.reason : null,
        );
    };

    return GatewayDatabase.of({
      database,
      environmentId,
      run,
      transaction,
      decoded,
      writeLifecycleReceipt,
    });
  });

import { chmodSync, existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { AuthSessionId, type AuthEnvironmentScope } from "@mend/t3-contracts";
import { assert, describe, it, TestClock } from "@mend/test-ci/effect-vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { openGatewayState } from "./support/gateway-state.ts";
import { testBearerSession } from "./support/stubs.ts";

/**
 * Review round 1, finding 8: a message id comes from the client, so the id map is keyed by the
 * Mend turn and a recorded turn is never replaced.
 */

describe("the id map", () => {
  it.effect("keeps service tiers per person and clears a single person's choice", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* openGatewayState(":memory:");
        yield* state.setNextChoices("ada", "session-1", { speed: "fast" });
        yield* state.setNextChoices("bea", "session-1", { speed: "standard" });
        assert.strictEqual((yield* state.listNextSpeeds("ada")).get("session-1"), "fast");
        assert.strictEqual((yield* state.listNextSpeeds("bea")).get("session-1"), "standard");
        yield* state.setNextChoices("ada", "session-1", { speed: null });
        assert.isFalse((yield* state.listNextSpeeds("ada")).has("session-1"));
        assert.strictEqual((yield* state.listNextSpeeds("bea")).get("session-1"), "standard");
      }),
    ),
  );

  it.effect("keeps a client's message id per turn, never across sessions or owners", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* openGatewayState(":memory:");
        yield* state.recordTurnIds(
          { sessionId: "session-a", turnId: "turn-a", runId: "t3-run:a", messageId: "same" },
          1,
        );
        // Another person picks the same message id in their own session.
        yield* state.recordTurnIds(
          { sessionId: "session-b", turnId: "turn-b", runId: "t3-run:b", messageId: "same" },
          2,
        );
        // A second claim on a recorded turn changes nothing.
        yield* state.recordTurnIds(
          { sessionId: "session-a", turnId: "turn-a", runId: "t3-run:x", messageId: "hijack" },
          3,
        );
        const ids = yield* state.listTurnIds();
        assert.deepStrictEqual(
          ids
            .map((row) => [row.sessionId, row.turnId, row.runId, row.messageId])
            .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
          [
            ["session-a", "turn-a", "t3-run:a", "same"],
            ["session-b", "turn-b", "t3-run:b", "same"],
          ],
        );
      }),
    ),
  );

  it.effect("migrates a state file whose message ids were a global key", () =>
    Effect.gen(function* () {
      const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-state-")), "state.sqlite");
      // A state file as migration 2 left it.
      const old = new DatabaseSync(path);
      old.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE bearer_sessions (session_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
          device_token TEXT NOT NULL, mend_user_id TEXT NOT NULL, mend_user_name TEXT NOT NULL,
          mend_user_email TEXT NOT NULL, mend_device_id TEXT NOT NULL, scopes TEXT NOT NULL,
          client_label TEXT, client_device_type TEXT NOT NULL, client_os TEXT,
          issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE TABLE project_ids (project_id TEXT PRIMARY KEY, mend_project_id TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL);
        CREATE TABLE thread_ids (thread_id TEXT PRIMARY KEY, mend_session_id TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL);
        CREATE TABLE message_ids (message_id TEXT PRIMARY KEY, mend_session_id TEXT NOT NULL,
          mend_ref TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (mend_session_id, mend_ref));
        CREATE TABLE run_ids (run_id TEXT PRIMARY KEY, mend_session_id TEXT NOT NULL,
          mend_turn_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
        INSERT INTO message_ids VALUES ('kept', 'session-a', 'turn-a', 1);
        INSERT INTO run_ids VALUES ('t3-run:a', 'session-a', 'turn-a', 1);
        PRAGMA user_version = 2;
      `);
      old.close();

      const ids = yield* Effect.scoped(
        openGatewayState(path).pipe(
          Effect.tap((state) =>
            state.recordTurnIds(
              { sessionId: "session-b", turnId: "turn-b", runId: "t3-run:b", messageId: "kept" },
              2,
            ),
          ),
          Effect.flatMap((state) => state.listTurnIds()),
        ),
      );
      assert.deepStrictEqual(
        ids
          .toSorted((a, b) => a.sessionId.localeCompare(b.sessionId))
          .map((row) => [row.sessionId, row.messageId]),
        [
          ["session-a", "kept"],
          ["session-b", "kept"],
        ],
      );
    }),
  );
});

describe("stored grants", () => {
  it.effect("adds personal settings only to a full previous standard grant, once", () =>
    Effect.gen(function* () {
      const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-settings-grants-")), "state.sqlite");
      const prior: ReadonlyArray<AuthEnvironmentScope> = [
        "orchestration:read",
        "orchestration:operate",
        "diagnostics:read",
        "terminal:read",
        "terminal:operate",
        "source-control:write",
        "filesystem:read",
        "filesystem:write",
      ];
      const samples: ReadonlyArray<readonly [string, ReadonlyArray<AuthEnvironmentScope>]> = [
        ["standard", prior],
        ["narrow", prior.filter((scope) => scope !== "diagnostics:read")],
        ["without-file-write", prior.filter((scope) => scope !== "filesystem:write")],
        ["reader", ["orchestration:read"]],
        ["explicit", [...prior, "settings:write"]],
      ];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          for (const [id, scopes] of samples)
            yield* state.insertSession({
              ...testBearerSession,
              sessionId: AuthSessionId.make(id),
              tokenHash: `hash-${id}`,
              scopes,
            });
        }),
      );
      const database = new DatabaseSync(path);
      const version = database.prepare("PRAGMA user_version").get()?.user_version;
      assert.strictEqual(typeof version, "number");
      if (typeof version !== "number") return assert.fail("Expected the current schema version.");
      database.exec(`DROP TABLE person_settings; PRAGMA user_version = ${version - 2}`);
      database.close();
      for (let reopen = 0; reopen < 2; reopen++)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const state = yield* openGatewayState(path);
            for (const [id, scopes] of samples) {
              const session = Option.getOrThrow(
                yield* state.findSessionById(AuthSessionId.make(id)),
              );
              assert.deepStrictEqual(
                session.scopes,
                id === "standard"
                  ? [...scopes, "settings:write", "providers:manage"]
                  : id === "explicit"
                    ? [...scopes, "providers:manage"]
                    : scopes,
              );
            }
          }),
        );
    }),
  );

  it.effect("gives source-control:write back once to a grant narrowed while it was withheld", () =>
    Effect.gen(function* () {
      const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-grants-")), "state.sqlite");
      const stored: ReadonlyArray<readonly [string, ReadonlyArray<AuthEnvironmentScope>]> = [
        [
          "narrowed",
          [
            "orchestration:read",
            "orchestration:operate",
            "terminal:read",
            "terminal:operate",
            "filesystem:read",
          ],
        ],
        [
          "asked-in-another-order",
          [
            "filesystem:read",
            "terminal:operate",
            "orchestration:read",
            "terminal:read",
            "orchestration:operate",
          ],
        ],
        ["read-only", ["orchestration:read"]],
        [
          "already-granted",
          [
            "orchestration:read",
            "orchestration:operate",
            "terminal:read",
            "terminal:operate",
            "filesystem:read",
            "source-control:write",
          ],
        ],
        [
          "legacy",
          [
            "orchestration:read",
            "orchestration:operate",
            "terminal:operate",
            "review:write",
            "relay:read",
          ],
        ],
      ];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          for (const [id, scopes] of stored) {
            yield* state.insertSession({
              ...testBearerSession,
              sessionId: AuthSessionId.make(id),
              tokenHash: `hash-${id}`,
              scopes,
            });
          }
        }),
      );
      // Back to migration 15, so the widening (16) runs on the next open; what migrations 17 to 19
      // added goes too, since they run again after it.
      const old = new DatabaseSync(path);
      old.exec(`
        DROP TABLE person_settings;
        DROP TABLE next_speeds;
        DROP TABLE thread_pull_requests;
        ALTER TABLE queued_messages DROP COLUMN selection;
        DROP TABLE steer_messages;
        DROP TABLE sent_steers;
        DROP TABLE lifecycle_receipts;
        ALTER TABLE queued_messages DROP COLUMN workspace_preparation;
        ALTER TABLE queued_messages DROP COLUMN preparation_failed;
        DROP TABLE queue_preparations;
        DROP TABLE project_scripts;
        PRAGMA user_version = 15;
      `);
      old.close();

      const read = yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          const scopes = new Map<string, ReadonlyArray<AuthEnvironmentScope>>();
          for (const [id] of stored) {
            const session = yield* state.findSessionById(AuthSessionId.make(id));
            scopes.set(id, Option.getOrThrow(session).scopes);
          }
          return scopes;
        }),
      );
      assert.deepStrictEqual(read.get("narrowed"), [
        "orchestration:read",
        "orchestration:operate",
        "terminal:read",
        "terminal:operate",
        "filesystem:read",
        "source-control:write",
        "filesystem:write",
        "diagnostics:read",
        "settings:write",
        "providers:manage",
      ]);
      assert.deepStrictEqual(read.get("asked-in-another-order"), [
        "filesystem:read",
        "terminal:operate",
        "orchestration:read",
        "terminal:read",
        "orchestration:operate",
        "source-control:write",
        "filesystem:write",
        "diagnostics:read",
        "settings:write",
        "providers:manage",
      ]);
      assert.deepStrictEqual(read.get("already-granted"), [
        ...(stored.find(([key]) => key === "already-granted")?.[1] ?? []),
        "filesystem:write",
        "diagnostics:read",
        "settings:write",
        "providers:manage",
      ]);
      for (const id of ["read-only", "legacy"]) {
        assert.deepStrictEqual(
          read.get(id),
          stored.find(([key]) => key === id)?.[1],
          `${id} stays as stored`,
        );
      }
    }),
  );
  it.effect("keeps a five-scope pairing made after the widening as asked, across a restart", () =>
    Effect.gen(function* () {
      const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-grants-")), "state.sqlite");
      const five: ReadonlyArray<AuthEnvironmentScope> = [
        "orchestration:read",
        "orchestration:operate",
        "terminal:read",
        "terminal:operate",
        "filesystem:read",
      ];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          yield* state.insertSession({
            ...testBearerSession,
            sessionId: AuthSessionId.make("paired-after"),
            tokenHash: "hash-paired-after",
            scopes: five,
          });
        }),
      );
      const scopesAfterRestart = yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          const session = yield* state.findSessionById(AuthSessionId.make("paired-after"));
          return Option.getOrThrow(session).scopes;
        }),
      );
      assert.deepStrictEqual(scopesAfterRestart, five);
    }),
  );
});

const modeOf = (path: string) => statSync(path).mode & 0o777;

/**
 * Spec divergence 1 (t3code-gateway.md): the state file holds every paired person's Mend device
 * token, so only the gateway's own user may read it.
 */
describe("lifecycle receipts", () => {
  const snoozed = {
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: "2026-10-24T20:00:00.000Z",
    snoozedAt: "2026-10-24T19:00:00.000Z",
    lastSnoozeWakeAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    autoSettleDisabledAt: null,
  } as const;

  it.effect("keeps a lifecycle a state file kept at migration 18 as it was", () =>
    Effect.gen(function* () {
      const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-receipts-")), "state.sqlite");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          yield* state.setLifecycle("user-1", "session-1", snoozed);
        }),
      );
      const old = new DatabaseSync(path);
      old.exec(`
        DROP TABLE person_settings;
        DROP TABLE next_speeds;
        DROP TABLE thread_pull_requests;
        ALTER TABLE queued_messages DROP COLUMN selection;
        DROP TABLE steer_messages;
        DROP TABLE sent_steers;
        DROP TABLE lifecycle_receipts;
        ALTER TABLE thread_lifecycles ADD COLUMN last_command_id TEXT;
        UPDATE thread_lifecycles SET last_command_id = 'command-1';
        PRAGMA user_version = 18;
      `);
      old.close();

      const read = yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(path);
          yield* state.keepLifecycleReceipt("user-1", {
            commandId: "command-2",
            sessionId: "session-1",
            answer: { _tag: "Applied", sequence: 7 },
          });
          return {
            lifecycles: yield* state.listLifecycles("user-1"),
            receipt: yield* state.lifecycleReceipt("user-1", "command-2"),
          };
        }),
      );
      assert.deepStrictEqual(read.lifecycles.get("session-1"), snoozed);
      assert.deepStrictEqual(Option.getOrThrow(read.receipt).answer, {
        _tag: "Applied",
        sequence: 7,
      });
    }),
  );

  it.effect("are a person's own, and go with the thread they were for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* openGatewayState(":memory:");
        yield* state.setLifecycle("user-1", "session-1", snoozed, {
          commandId: "snooze",
          sessionId: "session-1",
          answer: { _tag: "Applied", sequence: 3 },
        });
        yield* state.keepLifecycleReceipt("user-1", {
          commandId: "settle",
          sessionId: "session-2",
          answer: { _tag: "Refused", reason: "The thread is archived. Unarchive it first." },
        });
        assert.isTrue(Option.isNone(yield* state.lifecycleReceipt("user-2", "snooze")));
        assert.deepStrictEqual(
          Option.getOrThrow(yield* state.lifecycleReceipt("user-1", "settle")).answer,
          { _tag: "Refused", reason: "The thread is archived. Unarchive it first." },
        );

        // Letting go of the lifecycle keeps its receipts; deleting the thread lets go of them.
        yield* state.setLifecycle("user-1", "session-1", null);
        assert.isTrue(Option.isSome(yield* state.lifecycleReceipt("user-1", "snooze")));
        yield* state.forgetThread("user-1", "session-1");
        assert.isTrue(Option.isNone(yield* state.lifecycleReceipt("user-1", "snooze")));
        assert.isTrue(Option.isSome(yield* state.lifecycleReceipt("user-1", "settle")));
      }),
    ),
  );
});

describe("the state file's permissions", () => {
  it.effect("creates the file 0600 in a directory of its own 0700, WAL files included", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = join(mkdtempSync(join(tmpdir(), "t3-gateway-mode-")), "mend", "t3");
        const path = join(directory, "state.sqlite");
        const state = yield* openGatewayState(path);
        yield* state.recordTurnIds(
          { sessionId: "session", turnId: "turn", runId: "t3-run:1", messageId: "message" },
          1,
        );
        assert.strictEqual(modeOf(directory), 0o700);
        assert.strictEqual(modeOf(path), 0o600);
        for (const file of [`${path}-wal`, `${path}-shm`]) {
          if (existsSync(file)) assert.strictEqual(modeOf(file), 0o600, file);
        }
      }),
    ),
  );

  it.effect("narrows a file an older gateway left readable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = join(mkdtempSync(join(tmpdir(), "t3-gateway-mode-")), "state.sqlite");
        writeFileSync(path, "");
        chmodSync(path, 0o644);
        yield* openGatewayState(path);
        assert.strictEqual(modeOf(path), 0o600);
      }),
    ),
  );
});

describe("sequence reservations", () => {
  it.effect("start at the clock, above any sequence a gateway gave before it kept one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* openGatewayState(":memory:");
        const clock = Date.UTC(2026, 9, 14);
        yield* TestClock.setTime(clock);
        const first = yield* state.reserveSequences(0, 1_000);
        assert.strictEqual(first, clock);
        // One mark for the whole gateway: the next reservation, any person's, starts past it.
        const second = yield* state.reserveSequences(0, 1_000);
        assert.strictEqual(second, first + 1_000);
        const asked = yield* state.reserveSequences(second + 5_000, 10);
        assert.strictEqual(asked, second + 5_000);
      }),
    ),
  );
});

/** A kept image of one byte, for a person's message. */
const keptImage = (id: string, messageId: string) => ({
  id,
  threadId: "session-1",
  messageId,
  position: 0,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 1,
  placement: null,
  bytes: new Uint8Array([1]),
});

describe("kept images", () => {
  it.effect(
    "lets go of a dropped draft's images, and keeps what a message sent or waits with",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const state = yield* openGatewayState(":memory:");
          yield* state.saveImages(
            "user-1",
            [keptImage("draft", "message-draft"), keptImage("sent", "message-sent")],
            1,
          );
          yield* state.saveImages("user-2", [keptImage("other", "message-other")], 1);
          yield* state.recordSentImages("user-1", "message-sent", [
            { imageId: "sent", path: "/workspace/harness-home/paste/a.png" },
          ]);
          // A person's own sweep touches only their images.
          assert.deepStrictEqual(yield* state.pruneImages(10, "user-1"), ["draft"]);
          assert.deepStrictEqual(
            (yield* state.listImages("user-1")).map((kept) => kept.id),
            ["sent"],
          );
          assert.deepStrictEqual(yield* state.pruneImages(10, null), ["other"]);
          assert.deepStrictEqual(
            (yield* state.listSentImages("user-1"))
              .get("message-sent")
              ?.map((sent) => sent.imageId),
            ["sent"],
          );
        }),
      ),
  );
});

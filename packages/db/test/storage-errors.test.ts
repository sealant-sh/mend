import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Exit } from "effect";
import { SqlError } from "effect/sql";
import { describe, expect, it } from "vitest";

import {
  ConversationStorageError,
  failTransientStorage,
  isTransientStorageFailure,
} from "../src/errors.ts";

const failed = (reason: SqlError.SqlError["reason"]) => new SqlError.SqlError({ reason });
const pgError = (code: string) =>
  Object.assign(new Error(`postgres ${code}`), { code, severity: "FATAL" });

describe("which storage failures pass", () => {
  it.each([
    ["a lost connection", failed(new SqlError.ConnectionError({ cause: new Error("ECONNRESET") }))],
    ["a deadlock", failed(new SqlError.DeadlockError({ cause: pgError("40P01") }))],
    ["a serialization failure", failed(new SqlError.SerializationError({ cause: null }))],
    [
      "a statement timeout",
      failed(new SqlError.StatementTimeoutError({ cause: pgError("57014") })),
    ],
    ["an admin shutdown", failed(new SqlError.UnknownError({ cause: pgError("57P01") }))],
    ["too many connections", failed(new SqlError.UnknownError({ cause: pgError("53300") }))],
  ])("%s is transient", (_, error) => {
    expect(isTransientStorageFailure(error)).toBe(true);
    // drizzle wraps a failed query's SqlError.
    expect(
      isTransientStorageFailure(
        new EffectDrizzleQueryError({ query: "select 1", params: [], cause: error }),
      ),
    ).toBe(true);
  });

  it.each([
    ["a syntax error", failed(new SqlError.SqlSyntaxError({ cause: pgError("42601") }))],
    [
      "a unique violation",
      failed(
        new SqlError.UniqueViolation({ cause: pgError("23505"), constraint: "agent_items_pkey" }),
      ),
    ],
    ["an unknown failure", failed(new SqlError.UnknownError({ cause: pgError("XX000") }))],
    ["a TypeError", new TypeError("Cannot read properties of undefined")],
    ["a string", "agent item insert returned no row"],
  ])("%s is not", (_, error) => {
    expect(isTransientStorageFailure(error)).toBe(false);
  });

  it("keeps a transient failure typed and makes any other a defect", () => {
    const transient = Effect.runSync(
      Effect.fail(failed(new SqlError.ConnectionError({ cause: null }))).pipe(
        failTransientStorage("upsertItem"),
        Effect.flip,
      ),
    );
    expect(transient).toBeInstanceOf(ConversationStorageError);
    expect(transient.operation).toBe("upsertItem");

    const deterministic = Effect.runSyncExit(
      Effect.fail(failed(new SqlError.SqlSyntaxError({ cause: null }))).pipe(
        failTransientStorage("upsertItem"),
      ),
    );
    expect(Exit.isFailure(deterministic) && deterministic.cause.reasons[0]?._tag).toBe("Die");
  });
});

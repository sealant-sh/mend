import { failedQuery } from "@mend/db/testing";
import { REMOVAL_START_REFUSED, REMOVAL_START_REFUSED_STOPPED } from "@mend/domain/workbench";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import { removalInProgressOf } from "./removal-refusal.ts";

/** A session insert whose query failed as the driver reports `code`. */
const insertFailing = (code: string) =>
  Effect.die(
    failedQuery({
      query: "insert into agent_sessions",
      params: [],
      cause: { message: "refused", cause: { code } },
    }),
  );

const refusalOf = async (code: string) => {
  const exit = await Effect.runPromise(Effect.exit(insertFailing(code)));
  return Exit.isFailure(exit) ? removalInProgressOf(exit.cause) : undefined;
};

describe("a session start that met a removal's mark in the database", () => {
  it("answers RemovalInProgress for a removal at work", async () => {
    expect(await refusalOf("MRFEN")).toMatchObject({
      _tag: "RemovalInProgress",
      message: REMOVAL_START_REFUSED,
    });
  });

  it("says a deletion that stopped partway is finished by removing it again", async () => {
    expect(await refusalOf("MRFES")).toMatchObject({
      _tag: "RemovalInProgress",
      message: REMOVAL_START_REFUSED_STOPPED,
    });
  });

  it("reads no refusal into any other failure", async () => {
    expect(await refusalOf("23505")).toBeNull();
  });
});

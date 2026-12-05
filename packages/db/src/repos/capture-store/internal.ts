import { Schema } from "effect";

import { type CaptureScopeRef, captureScopesOf } from "../capture-store.ts";

/**
 * `capture_seals.scopes` as stored (`[{worktreeId, epoch}]`, 0092), `own` always among them: a
 * seal recorded before 0092 names only its own epoch unless the migration found more.
 */
export const scopesOfRow = (
  own: CaptureScopeRef,
  stored: unknown,
): ReadonlyArray<CaptureScopeRef> => {
  const listed: Array<CaptureScopeRef> = [];
  if (Array.isArray(stored)) {
    for (const entry of stored) {
      if (typeof entry !== "object" || entry === null) continue;
      const worktreeId: unknown = Reflect.get(entry, "worktreeId");
      const epoch: unknown = Reflect.get(entry, "epoch");
      const number = typeof epoch === "string" ? Number(epoch) : epoch;
      if (
        typeof worktreeId === "string" &&
        typeof number === "number" &&
        Number.isSafeInteger(number)
      ) {
        listed.push({ worktreeId, epoch: number });
      }
    }
  }
  return captureScopesOf(
    own,
    listed.map((scope) => `captures/${scope.worktreeId}/${scope.epoch}/`),
  );
};

export const ReferenceStateRow = Schema.Struct({
  guards: Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.String])),
  tombstones: Schema.Array(Schema.Struct({ key: Schema.String, deleted: Schema.Boolean })),
});

export const digestOf = (key: string) => key.slice(key.lastIndexOf("/") + 1).replace(/\.idx$/, "");

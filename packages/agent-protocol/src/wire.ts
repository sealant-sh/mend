/**
 * Effect `Schema` primitives for reading what agent CLIs write: JSON-RPC and stream-json lines,
 * their tool results, and their own conversation files. Internal to this package.
 *
 * The wire is read leniently. Agent CLIs add fields and variants between releases, so a struct
 * here ignores keys it does not name, a `tolerant` field that has the wrong type reads as absent
 * instead of failing the whole payload, and `decodeEach` keeps the entries of a list that decode
 * and drops the rest. Every decoder is compiled once, at module scope, because most of them run
 * on each line of a stream.
 */
import { Effect, Option, Schema } from "effect";

/** A JSON object: any non-null, non-array object. */
export const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
export type JsonObject = typeof JsonObject.Type;
export const isJsonObject: (value: unknown) => value is JsonObject = Schema.is(JsonObject);

/** A JSON array of anything. */
export const UnknownArray = Schema.Array(Schema.Unknown);
export const isUnknownArray: (value: unknown) => value is ReadonlyArray<unknown> =
  Schema.is(UnknownArray);

export const isString: (value: unknown) => value is string = Schema.is(Schema.String);

/** A count as agents report one: a non-negative safe integer. */
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const isCount = Schema.is(Count);
const isInteger = Schema.is(Schema.Int);

/** A JSON-RPC 2.0 request id: a string or a safe integer. */
export const JsonRpcId = Schema.Union([Schema.String, Schema.Int]);
export type JsonRpcId = typeof JsonRpcId.Type;
const isJsonRpcId = Schema.is(JsonRpcId);
export const rpcIdOf = (value: unknown): JsonRpcId | null => (isJsonRpcId(value) ? value : null);

/** A command as Codex writes it: one string, or its argv. */
const CommandLine = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const decodeCommandLine = Schema.decodeUnknownOption(CommandLine);
export const commandLineOf = (value: unknown): string | null =>
  Option.match(decodeCommandLine(value), {
    onNone: () => null,
    onSome: (command) => (typeof command === "string" ? command : command.join(" ")),
  });

/**
 * A struct field that reads as absent when it is missing or has the wrong type, so one field an
 * agent changed never hides the fields beside it.
 */
export const tolerant = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

/**
 * Decode each entry of a wire list on its own, keeping those that decode in order. A value that
 * is not a list reads as an empty one.
 */
export const decodeEach =
  <A>(decode: (input: unknown) => Option.Option<A>) =>
  (value: unknown): ReadonlyArray<A> =>
    isUnknownArray(value) ? value.flatMap((entry) => Option.toArray(decode(entry))) : [];

/** `value` when it is a JSON object, else null. */
export const objectOf = (value: unknown): JsonObject | null => (isJsonObject(value) ? value : null);

/** The value at `key` of `value`; undefined when `value` is not an object. */
export const field = (value: unknown, key: string): unknown => objectOf(value)?.[key];

/** The JSON object at `key` of `value`; null when either is not an object. */
export const objectField = (value: unknown, key: string): JsonObject | null =>
  objectOf(objectOf(value)?.[key]);

/** The string at `key` of `value`; null when `value` is not an object or the field not a string. */
export const stringField = (value: unknown, key: string): string | null => {
  const at = objectOf(value)?.[key];
  return isString(at) ? at : null;
};

/** The count at `key` of `value`; null unless it is a non-negative safe integer. */
export const countField = (value: unknown, key: string): number | null => {
  const at = objectOf(value)?.[key];
  return isCount(at) ? at : null;
};

/** The safe integer at `key` of `value`, negative ones included; null otherwise. */
export const integerField = (value: unknown, key: string): number | null => {
  const at = objectOf(value)?.[key];
  return isInteger(at) ? at : null;
};

/** The list at `key` of `value`; null when `value` is not an object or the field not a list. */
export const arrayField = (value: unknown, key: string): ReadonlyArray<unknown> | null => {
  const at = objectOf(value)?.[key];
  return isUnknownArray(at) ? at : null;
};

/**
 * The wire between the memory Mend in a test process and the `mend acp` children it starts
 * (`relay.ts`, `acp-child.ts`): JSON that keeps Dates, bytes and bigints, and Mend's three failures.
 */
import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { Schema } from "effect";

import {
  MendAuthRequired,
  type MendError,
  MendRefused,
  MendUnreachable,
} from "../../src/mend-api.ts";

export const encodeRelay = (value: unknown): string =>
  JSON.stringify(value, function (this: Record<string, unknown>, key: string, encoded: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bytes: Buffer.from(raw).toString("base64") };
    if (typeof raw === "bigint") return { $bigint: raw.toString() };
    return encoded;
  });

export const decodeRelay = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown) => {
    if (typeof value !== "object" || value === null) return value;
    if ("$date" in value && typeof value.$date === "string") return new Date(value.$date);
    if ("$bytes" in value && typeof value.$bytes === "string")
      return new Uint8Array(Buffer.from(value.$bytes, "base64"));
    if ("$bigint" in value && typeof value.$bigint === "string") return BigInt(value.$bigint);
    return value;
  });

/** One relayed call's answer: its value, or one of Mend's three failures. */
export const RelayAnswer = Schema.Union([
  Schema.Struct({ ok: Schema.Unknown }),
  Schema.Struct({
    error: Schema.Struct({
      _tag: Schema.Literals(["MendAuthRequired", "MendRefused", "MendUnreachable"]),
      operation: Schema.String,
      tag: Schema.NullOr(Schema.String),
      message: Schema.String,
    }),
  }),
]);
export type RelayAnswer = typeof RelayAnswer.Type;

export const decodeAnswer = (text: string): RelayAnswer =>
  Schema.decodeUnknownSync(RelayAnswer)(decodeRelay(text));

/** A conversation event as Mend's stream carries it, one JSON line each. */
const EventJson = Schema.fromJsonString(Schema.toCodecJson(ConversationEvent));
export const encodeEvent = Schema.encodeSync(EventJson);
export const decodeEvent = Schema.decodeUnknownSync(EventJson);

export const answerOfError = (error: MendError): RelayAnswer => ({
  error: {
    _tag: error._tag,
    operation: "operation" in error ? error.operation : "",
    tag: error._tag === "MendRefused" ? error.tag : null,
    message: error.message,
  },
});

export const errorOfAnswer = (
  error: Extract<RelayAnswer, { readonly error: unknown }>["error"],
): MendError => {
  switch (error._tag) {
    case "MendAuthRequired":
      return new MendAuthRequired({ message: error.message });
    case "MendRefused":
      return new MendRefused({
        operation: error.operation,
        tag: error.tag,
        message: error.message,
      });
    case "MendUnreachable":
      return new MendUnreachable({
        operation: error.operation,
        message: error.message,
        cause: null,
      });
  }
};

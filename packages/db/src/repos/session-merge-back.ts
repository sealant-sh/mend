import { AgentTurnId } from "@mend/domain";
import {
  MergeBackContext,
  MergeBackRequest,
  MergeBackTransfer,
  SessionHistoryRefusedError,
} from "@mend/domain/workbench";
import { Schema } from "effect";

export const refused = (reason: SessionHistoryRefusedError["reason"], message: string) =>
  new SessionHistoryRefusedError({ reason, message });

const Row = Schema.Struct({
  context: MergeBackContext,
  request: MergeBackRequest,
  actorId: Schema.String,
  commandId: Schema.String,
  status: Schema.Literals(["pending", "consumed", "superseded"]),
  targetTurnId: Schema.NullOr(AgentTurnId),
  consumedAt: Schema.NullOr(Schema.Date),
});
export const receipt = (raw: unknown): MergeBackTransfer => {
  const row = Schema.decodeUnknownSync(Row)(raw);
  return Schema.decodeUnknownSync(MergeBackTransfer)({
    ...row.context,
    at: row.request.at,
    commandId: row.commandId,
    requestedBy: row.actorId,
    state:
      row.status === "consumed"
        ? { kind: "consumed", turnId: row.targetTurnId, consumedAt: row.consumedAt }
        : { kind: row.status },
  });
};
export const compact = (text: string): string => {
  const value = text.replace(/\s+/gu, " ").trim();
  return value.length > 240 ? `${value.slice(0, 237)}...` : value;
};

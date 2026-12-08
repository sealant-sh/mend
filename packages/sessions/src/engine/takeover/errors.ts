import {
  FencedPreservationRefusalReason as FencedPreservationRefusalReasonSchema,
  SessionTakeoverRefusalReason as SessionTakeoverRefusalReasonSchema,
} from "@mend/api-contracts";
import { SessionId } from "@mend/domain";
import { Schema } from "effect";

export class SessionTakeoverRefusedError extends Schema.TaggedError<SessionTakeoverRefusedError>()(
  "SessionTakeoverRefusedError",
  {
    sessionId: SessionId,
    reason: SessionTakeoverRefusalReasonSchema,
    message: Schema.String,
    lastSavedCaptureN: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    lastSavedAt: Schema.optionalKey(Schema.NullOr(Schema.Date)),
  },
) {
  get typedReason() {
    return this.reason;
  }
  get typedSessionId() {
    return this.sessionId;
  }
}

export class FencedPreservationRefusedError extends Schema.TaggedError<FencedPreservationRefusedError>()(
  "FencedPreservationRefusedError",
  {
    sessionId: SessionId,
    reason: FencedPreservationRefusalReasonSchema,
    message: Schema.String,
  },
) {
  get typedReason() {
    return this.reason;
  }
  get typedSessionId() {
    return this.sessionId;
  }
}

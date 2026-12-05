import { WorktreeId } from "@mend/domain";
import {
  HarnessLayout,
  HarnessLayoutSource,
  LinuxIdentity,
  WorkspaceRetirementState,
  WorkspaceRetirementStopKind,
} from "@mend/domain/workbench";
import { Schema } from "effect";

import { type ConversationHolder } from "../harness-layouts.ts";

/** How many names an allocation tries before it gives up (each a distinct hash). */
export const NAME_ATTEMPTS = 16;

export const IdentityRow = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  uid: Schema.Number,
});

export const decodeIdentityRow = Schema.decodeUnknownSync(IdentityRow);

export const identityOf = (row: unknown): LinuxIdentity => {
  const decoded = decodeIdentityRow(row);
  return new LinuxIdentity({ accountId: decoded.userId, name: decoded.name, uid: decoded.uid });
};

export const LaunchRow = Schema.Struct({
  launchId: Schema.String,
  worktreeId: WorktreeId,
  sessionId: Schema.String,
  layout: HarnessLayout,
  source: HarnessLayoutSource,
  reason: Schema.NullOr(Schema.String),
  imageKey: Schema.NullOr(Schema.String),
  confirmed: Schema.Boolean,
});

export const decodeLaunchRow = Schema.decodeUnknownSync(LaunchRow);

export const WorktreeLayoutRow = Schema.Struct({
  layout: Schema.NullOr(Schema.Literal("person")),
  requested: Schema.NullOr(HarnessLayout),
});

export const decodeWorktreeLayoutRow = Schema.decodeUnknownSync(WorktreeLayoutRow);

export const CapabilityRow = Schema.Struct({
  imageKey: Schema.String,
  runtime: Schema.String,
  person: Schema.Boolean,
  missing: Schema.Array(Schema.String),
  confirmed: Schema.Boolean,
  observedAt: Schema.Date,
});

export const decodeCapabilityRow = Schema.decodeUnknownSync(CapabilityRow);

export const HolderRow = Schema.Struct({
  launchId: Schema.NullOr(Schema.String),
  processId: Schema.NullOr(Schema.String),
  fence: Schema.BigInt,
});

export const decodeHolderRow = Schema.decodeUnknownSync(HolderRow);

export const holderOf = (row: unknown): ConversationHolder => {
  const decoded = decodeHolderRow(row);
  return { launchId: decoded.launchId, processId: decoded.processId, fence: Number(decoded.fence) };
};

export const MigrationRow = Schema.Struct({
  worktreeId: WorktreeId,
  captureId: Schema.String,
  captureN: Schema.Number,
  final: Schema.Boolean,
  creditedTo: Schema.NullOr(Schema.String),
  decidedBy: Schema.Literals(["home-record", "only-person", "nobody", "nothing"]),
  credited: Schema.Record(Schema.String, Schema.String),
  notCredited: Schema.Array(Schema.String),
});

export const decodeMigrationRow = Schema.decodeUnknownSync(MigrationRow);

export const RetirementRow = Schema.Struct({
  workspaceId: Schema.String,
  worktreeId: WorktreeId,
  sessionId: Schema.String,
  launcher: Schema.NullOr(Schema.String),
  preRelease: Schema.Boolean,
  state: WorkspaceRetirementState,
  stops: Schema.Array(Schema.Struct({ kind: WorkspaceRetirementStopKind, label: Schema.String })),
  reason: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Date),
  restart: Schema.Array(Schema.String),
  updatedAt: Schema.Date,
});

export const decodeRetirementRow = Schema.decodeUnknownSync(RetirementRow);

import { PreviewId, type ServiceId, type SessionProcessId, type WorktreeId } from "@mend/domain";
import {
  Preview,
  type PreviewControlIntent,
  type PreviewGatewayResolution,
} from "@mend/domain/workbench";
import { Schema } from "effect";

/**
 * How long a port's preview, removed or not, goes with no open connection before the port can go
 * to another preview (ADR 0017, decision 6). A page of the old
 * preview still open in a browser would otherwise run on the new preview's origin.
 */
export const TAILNET_PORT_QUIET_HOURS = 24;

/**
 * A connection is admitted without renewing its port's stamp while the stamp is younger than
 * this: the port is then at least 23 hours from any reclaim, and an open one is stamped each pass.
 */
export const TAILNET_PORT_RENEW_AFTER_HOURS = TAILNET_PORT_QUIET_HOURS / 24;

/** Default may be uncreated; an explicitly selected worktree must exist. */
export type ProjectPreviewSelection =
  | { readonly worktreeId: WorktreeId | null; readonly mode: "default" }
  | { readonly worktreeId: WorktreeId; readonly mode: "worktree" };

/** The preview on a port, and whether an admission renews the port before serving it. */
export interface TailnetPortHolder {
  readonly preview: Preview;
  readonly renewDue: boolean;
}

export type TailnetPortAssignment =
  | { readonly _tag: "Assigned"; readonly port: number }
  /** Every port was used within the quiet period; the first can go to another preview at `nextFreeAt`. */
  | { readonly _tag: "PoolFull"; readonly size: number; readonly nextFreeAt: Date | null }
  | { readonly _tag: "ReservedOutsidePool"; readonly port: number }
  | { readonly _tag: "Removed" };

export type PreviewControlRequest =
  | Omit<Extract<PreviewControlIntent, { readonly _tag: "Stop" }>, "seq">
  | Extract<PreviewControlIntent, { readonly _tag: "Start" }>;

export interface PreviewGatewaySnapshot {
  readonly preview: Preview;
  readonly resolution: PreviewGatewayResolution;
}

/** A live attempt's baseline, refreshed before the engine stops it. */
export interface PreviewIdleCandidate {
  readonly previewId: PreviewId;
  readonly serviceId: ServiceId;
  readonly attemptId: SessionProcessId;
  readonly lastAdmittedAt: Date | null;
  readonly startedAt: Date;
}

/** The gateway's read of a preview did not answer (a query failed); its caller decides. */
export class PreviewReadError extends Schema.TaggedError<PreviewReadError>()("PreviewReadError", {
  cause: Schema.Defect(),
}) {}

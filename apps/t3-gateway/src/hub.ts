/**
 * The projection hub (ADR 0012, "Projection"): one per paired person, shared by every socket and
 * request of theirs. It holds one Mend SSE stream, re-reads what each pointer names through Mend's
 * API as that person, rebuilds the t3code entities, diffs them against what it last sent, and
 * stamps each change with its own sequence, from a reservation that no later hub of the person
 * repeats. A client resuming after a sequence the hub still holds gets only what it missed
 * (`replay.ts`); any other gets a fresh snapshot, always a legal reset for a t3code client.
 *
 * Each part of the hub lives in its own module under `hub/`: `hub/person-hub.ts` builds a
 * person's hub from them, and `hub/projections.ts` keeps one per person. This module names the
 * hub's public surface.
 */

export type {
  ArchivedShellDelta,
  CwdLocation,
  LaunchedThreadId,
  PersonHub,
  PersonTokens,
  ProjectCreationRequest,
  ShellDelta,
  ShellSubscription,
  ThreadChange,
  ThreadCommands,
  ThreadLaunch,
  ThreadSnapshot,
  ThreadSubscription,
  ThreadWorkspace,
  WorktreeChange,
  WorktreeFile,
} from "./hub/api.ts";
export {
  type HubReadError,
  ThreadCommandRefused,
  type ThreadCommandFailure,
} from "./hub/errors.ts";
export { HUB_IDLE_TTL } from "./hub/limits.ts";
export { makePersonHub } from "./hub/person-hub.ts";
export { Projections, ProjectionsLive } from "./hub/projections.ts";
export { refreshKeyOf } from "./hub/refresh-keys.ts";

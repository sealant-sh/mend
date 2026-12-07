import { AgentActivity, SessionAsk, SessionStatus } from "@mend/domain/workbench";
import { Schema } from "effect";

/**
 * What `mend acp status --json` answers in its v1 envelope's `data`: the one Mend session an ACP
 * session (or a tool's thread) drives, as a tool's panel shows it. This is the contract the tools'
 * plugins parse (`integrations/paseo` mirrors it and tests that the two agree), so change it only
 * by adding, and never put a credential, a token or a URL that carries one in it.
 */

/** The session as a panel names and words it. */
export const AcpStatusSession = Schema.Struct({
  id: Schema.String,
  /** What every list calls it: its label, else its first message's first line, else "New session". */
  title: Schema.String,
  harness: Schema.String,
  status: SessionStatus,
  /**
   * The oldest request still waiting on a person; null when nothing waits. A command's text is
   * left out (`subject` null): a panel needs only that the agent waits, and where to answer it, and
   * a command line is where a credential is likeliest to be.
   */
  ask: Schema.NullOr(SessionAsk),
  /** Why a failed session ended, in Mend's words; null for any other status. */
  failure: Schema.NullOr(Schema.String),
  /** What a running agent is doing now; null when nothing says. A command's text is left out. */
  activity: Schema.NullOr(AgentActivity),
  /** Whether a turn is queued or running. */
  turnOpen: Schema.Boolean,
});
export type AcpStatusSession = typeof AcpStatusSession.Type;

/**
 * The size of the change (the worktree against its base) and the review comments still open. The
 * line counts cost the server a git run, so a read with `--no-line-counts` leaves them null and
 * takes the file count Mend made at its last checkpoint (null when it has made none yet).
 */
export const AcpStatusChange = Schema.Struct({
  files: Schema.NullOr(Schema.Int),
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  openComments: Schema.Int,
});
export type AcpStatusChange = typeof AcpStatusChange.Type;

/** One preview of the session's worktree. */
export const AcpStatusPreview = Schema.Struct({
  name: Schema.String,
  /** Mend's own status line for it, most telling first; null when there is nothing to say. */
  state: Schema.NullOr(Schema.String),
  /** Where a person opens it while the gateway serves it; null otherwise. */
  url: Schema.NullOr(Schema.String),
});
export type AcpStatusPreview = typeof AcpStatusPreview.Type;

/**
 * How a person reaches a Service from wherever the tool shows it (Mend's `serviceReach`, for a
 * client that is not on the Mend host): `link` opens `url`; `tunnel` means every endpoint is on the
 * Mend host's loopback, and `connect` brings it to the person's own machine; `none` has no endpoint.
 */
export const AcpServiceReach = Schema.Literals(["link", "tunnel", "none"]);

/** One Service of the session. */
export const AcpStatusService = Schema.Struct({
  name: Schema.String,
  /** Its observed state, as `mend service list` reports it. */
  state: Schema.String,
  /** Where a browser opens it; set only when `reach` is `link`, never a loopback address. */
  url: Schema.NullOr(Schema.String),
  reach: AcpServiceReach,
  /** The command that tunnels it (`mend service connect <name>`) when `reach` is `tunnel`. */
  connect: Schema.NullOr(Schema.String),
});
export type AcpStatusService = typeof AcpStatusService.Type;

/** The session's pages in Mend's web app. */
export const AcpStatusLinks = Schema.Struct({
  session: Schema.String,
  /** The change's review; null before the worktree has a change. */
  review: Schema.NullOr(Schema.String),
});
export type AcpStatusLinks = typeof AcpStatusLinks.Type;

/** An ACP session that is recorded and has a Mend session behind it. */
export const AcpStatusAttached = Schema.Struct({
  state: Schema.Literal("attached"),
  /** The ACP session's local id, as the tool knows it. */
  acpSessionId: Schema.String,
  /** The Mend server's host, as a person reads it (`mend.example.com`): never its full URL. */
  server: Schema.String,
  session: AcpStatusSession,
  /** Null before the worktree has a change. */
  change: Schema.NullOr(AcpStatusChange),
  previews: Schema.Array(AcpStatusPreview),
  /** The worktree's own preview line when no preview is prepared; null otherwise. */
  previewsUnprepared: Schema.NullOr(Schema.String),
  services: Schema.Array(AcpStatusService),
  links: AcpStatusLinks,
  /**
   * Where the session's and previews' links open: `anywhere`, or `this-machine` when the server's
   * address is a loopback one, which only the machine that ran `mend` reaches.
   */
  linksReach: Schema.Literals(["anywhere", "this-machine"]),
});
export type AcpStatusAttached = typeof AcpStatusAttached.Type;

/** An ACP session the tool opened whose first prompt has not made a Mend session yet. */
export const AcpStatusNoSession = Schema.Struct({
  state: Schema.Literal("no-session"),
  acpSessionId: Schema.NullOr(Schema.String),
});
export type AcpStatusNoSession = typeof AcpStatusNoSession.Type;

/** The Mend session the row names no longer exists, or this login can no longer see it. */
export const AcpStatusGone = Schema.Struct({
  state: Schema.Literal("gone"),
  acpSessionId: Schema.String,
  sessionId: Schema.String,
});
export type AcpStatusGone = typeof AcpStatusGone.Type;

export const AcpStatus = Schema.Union([AcpStatusAttached, AcpStatusNoSession, AcpStatusGone]);
export type AcpStatus = typeof AcpStatus.Type;

/**
 * The `error.code`s `mend acp status` fails with, besides the CLI's own (`needs_input`):
 * `signed_out` (no login, or Mend refuses it), `other_server` (the session was recorded against a
 * different server than this login's), `unreachable` (Mend did not answer within 10 s, or answered
 * in a shape this mend cannot read), `refused` (Mend answered one of the reads with a refusal, in
 * its own words: a change whose last capture cannot be read, say) and `registry` (this machine's
 * ACP session records could not be read).
 */
export const AcpStatusErrorCode = Schema.Literals([
  "signed_out",
  "other_server",
  "unreachable",
  "refused",
  "registry",
]);
export type AcpStatusErrorCode = typeof AcpStatusErrorCode.Type;

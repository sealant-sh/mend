import { Schema } from "effect";

/**
 * What `GET /api/events` carries (docs/archive/ARCHITECTURE.md §4): small pointers, "something
 * about this changed", never the data itself. Clients re-read state through the API. Every
 * pointer is also the payload of the `mend_events` NOTIFY channel, verbatim, so a pointer
 * published by one process reaches every process's streams.
 *
 * Clients ignore a `type` they do not know: a new pointer reaches an old client as nothing.
 */
export const MendPointer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("issue"),
    issueId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("run"),
    runId: Schema.String,
    issueId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("run-progress"),
    runId: Schema.String,
    issueId: Schema.String,
    sequence: Schema.String,
    line: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("brief"),
    changeId: Schema.String,
    issueId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("brief-comment"),
    briefId: Schema.String,
    issueId: Schema.String,
  }),
  // ── Workbench events (plan §9.4) — same pointer discipline as above. ──
  Schema.Struct({
    type: Schema.Literal("project"),
    projectId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("session"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("session-progress"),
    sessionId: Schema.String,
    projectId: Schema.String,
    sequence: Schema.String,
    line: Schema.String,
  }),
  Schema.Struct({
    // A workspace process changed: created, status flip, port bound, ended.
    type: Schema.Literal("session-process"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // A protocol turn, item, or request was stored; clients re-read by cursor. The words as they
    // stream reach `GET /api/sessions/:id/stream` (`ConversationEvent`), not this pointer.
    type: Schema.Literal("agent-conversation"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // The container changed: created, renamed, removed, session membership moved.
    type: Schema.Literal("worktree"),
    worktreeId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // A capture became the head of the worktree's capture chain: its files as the latest capture
    // holds them moved. One per head move; `GET /worktrees/:id/changed-files` lists what differs.
    type: Schema.Literal("worktree-capture"),
    worktreeId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("session-change"),
    changeId: Schema.String,
    worktreeId: Schema.String,
    /** The contributing session (the change's mirror); kept while clients migrate. */
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("review-comment"),
    commentId: Schema.String,
    changeId: Schema.String,
    worktreeId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // One account's own facts changed — connected accounts, paired devices and CLI
    // sign-ins, the git access choice or key. The first-run checklist and Settings
    // re-read the facet; nothing project-scoped moves.
    //
    // `access`: the account lost access, to its organization (`organizationId`) or to all of it.
    // Every stream of the account ends on it, and a page says the person was removed.
    //
    // `sign-ins`: one or more of the account's sign-ins ended (signing out, a password change,
    // revoking one). On the bus it asks every stream of the account to check its own sign-in; only
    // a stream whose sign-in is gone ends. `renewed` names the sign-in a password change replaced
    // with a new one in the same browser: its streams end without a word, and the page opens its
    // stream again on the new one. A client hears `sign-ins`, without `renewed`, only on a stream
    // whose own sign-in ended: that page goes to sign-in.
    type: Schema.Literal("user"),
    userId: Schema.String,
    facet: Schema.Literals(["accounts", "devices", "git-access", "access", "sign-ins"]),
    organizationId: Schema.optionalKey(Schema.String),
    renewed: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("sign-in-organization"),
    userId: Schema.String,
    credential: Schema.String,
  }),
  Schema.Struct({
    // The owner (or an organization owner) turned shared control off: every process closes the
    // terminals and tunnels other accounts hold on this session. With `userId`, they took one
    // person's grant back (docs/adr/0026, decision 7): only that person's close.
    type: Schema.Literal("shared-control-off"),
    sessionId: Schema.String,
    projectId: Schema.String,
    ownerUserId: Schema.NullOr(Schema.String),
    userId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    // Membership, roles or invitations of one organization changed.
    type: Schema.Literal("organization"),
    organizationId: Schema.String,
  }),
  Schema.Struct({
    // A session's screen changed: it started or ended, its input changed hands, or its log grew.
    type: Schema.Literal("screen"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // An Executor call of one session was asked, answered, held for approval or expired.
    type: Schema.Literal("executor-call"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // What the next sender's turn waits for under shared control changed, or it stopped waiting.
    type: Schema.Literal("conversation-wait"),
    sessionId: Schema.String,
    projectId: Schema.String,
  }),
  Schema.Struct({
    // A workspace Mend keeps started for a person in this project was warmed, used, failed or
    // dropped. Each person re-reads their own.
    type: Schema.Literal("hot-workspaces"),
    projectId: Schema.String,
  }),
  Schema.Struct({
    // One account's clone moved on: a phase, git's progress, or its end. Not yet a project.
    type: Schema.Literal("adoption"),
    adoptionId: Schema.String,
    userId: Schema.String,
  }),
  Schema.Struct({
    // One account's session queued behind a clone was queued, started, failed or cancelled.
    type: Schema.Literal("queued-session"),
    queuedSessionId: Schema.String,
    userId: Schema.String,
  }),
  Schema.Struct({
    // A full check of the organization's Boat key started or ended.
    type: Schema.Literal("boat-key"),
    organizationId: Schema.String,
  }),
]).pipe(Schema.toTaggedUnion("type"));
export type MendPointer = typeof MendPointer.Type;

/**
 * Why a stream may have missed something, so the client reads everything it shows again once:
 *
 * - `subscribed`: the first frame of a stream opened with `Last-Event-ID` (a reconnect). Nothing
 *   from before it is replayed. A first connection gets none: its client is reading everything.
 * - `listen-lost`: the server's database listen connection dropped; pointers are lost until it
 *   is back.
 * - `listen-resumed`: it is back; a change made meanwhile is read now.
 * - `lagged`: this stream fell too far behind and the server dropped some of its pointers.
 */
export const MendResyncReason = Schema.Literals([
  "subscribed",
  "listen-lost",
  "listen-resumed",
  "lagged",
]);
export type MendResyncReason = typeof MendResyncReason.Type;

export const MendResync = Schema.Struct({
  type: Schema.Literal("resync"),
  reason: MendResyncReason,
});
export type MendResync = typeof MendResync.Type;

/**
 * The first frame of a first connection (one without `Last-Event-ID`), sent once the stream is
 * subscribed: from here on every change reaches it. What the client read before it asked for the
 * stream may have missed a change made meanwhile; what it reads after needs nothing. A client
 * re-reads only the former, so a page opening with its stream reads nothing twice. A client too
 * old to know it drops it as a frame it cannot decode.
 */
export const MendOpened = Schema.Struct({ type: Schema.Literal("opened") });
export type MendOpened = typeof MendOpened.Type;

/**
 * One frame's `data:` on `GET /api/events`. Each frame also has a monotonic `id:` for the stream
 * it is on. The stream replays nothing (pointers are not history), so a reconnect that sends
 * `Last-Event-ID` starts with `resync` (`subscribed`), and a first connection with `opened`.
 */
export const MendEvent = Schema.Union([...MendPointer.members, MendResync, MendOpened]).pipe(
  Schema.toTaggedUnion("type"),
);
export type MendEvent = typeof MendEvent.Type;

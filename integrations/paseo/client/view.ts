import type {
  ActivityKind,
  AskKind,
  PanelAnswer,
  SessionStatus,
  StatusAttached,
} from "../shared/status";

/** The words of a notice the panel shows in place of a session. */
export interface Notice {
  readonly kind: "notice";
  readonly tone: "muted" | "warning" | "danger";
  readonly title: string;
  readonly body: string;
  /** A command the person runs, shown as code. */
  readonly command: string | null;
  readonly link: { readonly label: string; readonly href: string } | null;
}

export type Tone = "muted" | "success" | "warning" | "danger" | "accent";

/** One row of a list of previews or Services. */
export interface LinkRow {
  readonly name: string;
  readonly state: string | null;
  /** What Open opens; null when there is nothing a person can open from here. */
  readonly url: string | null;
  /** The command that tunnels a Service only the Mend host reaches (`mend service connect …`). */
  readonly connect: string | null;
}

/** The session behind the agent, as the panel words it. */
export interface SessionView {
  readonly kind: "session";
  readonly title: string;
  readonly server: string;
  readonly status: { readonly label: string; readonly tone: Tone };
  /** What the agent does now, or why it failed. */
  readonly detail: string | null;
  /** What the agent waits for; the panel links to Mend to answer it. */
  readonly ask: string | null;
  /** `3 files · +120 −14`; null before the worktree has a change. */
  readonly change: string | null;
  readonly comments: string | null;
  readonly previews: readonly LinkRow[];
  readonly previewsNote: string | null;
  readonly services: readonly LinkRow[];
  readonly links: StatusAttached["links"];
  /** Said when the links open only on the machine Paseo's daemon runs on. */
  readonly linksNote: string | null;
  /** When the session was read, for a view kept after a failed read; null when it is current. */
  readonly asOf: string | null;
}

export type PanelView = { readonly kind: "loading" } | Notice | SessionView;

const notice = (
  tone: Notice["tone"],
  title: string,
  body: string,
  extra: Partial<Pick<Notice, "command" | "link">> = {},
): Notice => ({
  kind: "notice",
  tone,
  title,
  body,
  command: extra.command ?? null,
  link: extra.link ?? null,
});

const STATUS: Record<SessionStatus, { readonly label: string; readonly tone: Tone }> = {
  starting: { label: "Starting", tone: "accent" },
  running: { label: "Running", tone: "accent" },
  waiting: { label: "Waiting for you", tone: "warning" },
  idle: { label: "Idle", tone: "muted" },
  stopping: { label: "Stopping", tone: "muted" },
  completed: { label: "Completed · observed", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  stopped: { label: "Stopped", tone: "muted" },
};

const BETWEEN_TURNS = { label: "Turn completed · observed", tone: "success" } as const;

const ACTIVITY: Record<ActivityKind, string> = {
  command: "Running a command",
  edit: "Editing files",
  search: "Searching the web",
  tool: "Using a tool",
  thinking: "Thinking",
  writing: "Writing its reply",
  planning: "Planning",
  task: "Running a background task",
};

const ASK: Record<AskKind, string> = {
  question: "The agent asked a question",
  command: "The agent wants to run a command",
  edit: "The agent wants to edit a file",
  tool: "The agent wants to use a tool",
  decision: "The agent needs a decision",
};

const withSubject = (words: string, subject: string | null): string =>
  subject === null || subject === "" ? words : `${words}: ${subject}`;

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/** `+120 −14`, with a real minus sign, as review shows it. */
const lines = (additions: number, deletions: number): string => `+${additions} −${deletions}`;

/** `3 files · +120 −14`, leaving out what Mend has not counted yet; null when it has counted nothing. */
const changeLine = (change: NonNullable<StatusAttached["change"]>): string | null => {
  const parts = [
    change.files === null ? null : plural(change.files, "file", "files"),
    change.additions === null || change.deletions === null
      ? null
      : lines(change.additions, change.deletions),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
};

export const sessionViewOf = (status: StatusAttached): SessionView => {
  const { session, change } = status;
  const detail =
    session.status === "failed"
      ? session.failure
      : session.activity === null
        ? null
        : withSubject(ACTIVITY[session.activity.kind], session.activity.subject);
  return {
    kind: "session",
    title: session.title,
    server: status.server,
    status:
      // A conversation reads `running` between its turns too: only an open turn is work under way.
      session.status === "running" && !session.turnOpen && session.ask === null
        ? BETWEEN_TURNS
        : STATUS[session.status],
    detail,
    ask: session.ask === null ? null : withSubject(ASK[session.ask.kind], session.ask.subject),
    change: change === null ? null : changeLine(change),
    comments:
      change === null || change.openComments === 0
        ? null
        : plural(change.openComments, "open review comment", "open review comments"),
    previews: status.previews.map((preview) => ({ ...preview, connect: null })),
    previewsNote: status.previews.length === 0 ? status.previewsUnprepared : null,
    services: status.services.map((service) => ({
      name: service.name,
      state: service.state,
      url: service.reach === "link" ? service.url : null,
      connect: service.reach === "tunnel" ? service.connect : null,
    })),
    links: status.links,
    linksNote:
      status.linksReach === "this-machine"
        ? "These links open on the machine Paseo's daemon runs on: Mend's address there is a loopback one."
        : null,
    asOf: null,
  };
};

/**
 * The last session read, kept for a failed read that says nothing about the session (Mend did not
 * answer, or the plugin's RPC failed), with the time it was read.
 */
export interface LastRead {
  readonly status: StatusAttached;
  /** When it was read, as the person reads a time: `13:02`. */
  readonly at: string;
}

/**
 * Whether an answer settles that the session is no longer this panel's to show: it is gone, there
 * is no session, this machine is signed out or signed in to another Mend, or there is no CLI. Unlike
 * a missed read, it ends what the panel kept.
 */
export const losesAccess = (answer: PanelAnswer): boolean => {
  switch (answer.kind) {
    case "status":
      return answer.status.state !== "attached";
    case "not-mend":
    case "no-cli":
      return true;
    case "failed":
      return answer.code === "signed_out" || answer.code === "other_server";
  }
};

/** What the panel keeps after an answer: this read when it is a session, none after a loss. */
export const lastReadAfter = (
  answer: PanelAnswer,
  previous: LastRead | null,
  at: string,
): LastRead | null => {
  const attached = attachedOf(answer);
  if (attached !== null) return { status: attached, at };
  return losesAccess(answer) ? null : previous;
};

/**
 * The last session read, shown after a failed read: marked with when it was read, and with no
 * "Answer in Mend" for a request that may have been answered or closed since.
 */
const staleViewOf = (last: LastRead): SessionView => ({
  ...sessionViewOf(last.status),
  ask: null,
  asOf: last.at,
});

/** The notice for a failed read, worded by the CLI's error code. */
const failureNotice = (code: string | null, message: string): Notice => {
  switch (code) {
    case "signed_out":
      return notice(
        "warning",
        "Signed out of Mend",
        "Sign in on the machine Paseo's daemon runs on, then this panel and the agent work again.",
        { command: "mend login" },
      );
    case "other_server":
      return notice("warning", "Signed in to another Mend", message);
    case "unreachable":
      return notice("warning", "Mend is not answering", message);
    default:
      return notice("danger", "Mend could not be read", message);
  }
};

/**
 * What the panel shows. `answer` is the plugin's latest answer, `error` a failure of the plugin's
 * own RPC newer than that answer, `last` the session read kept by `lastReadAfter`. A failed read
 * that settles nothing (Mend did not answer, the RPC failed) shows `last` marked stale, with the
 * failure beside it; an answer that ends access (`losesAccess`) shows only its notice.
 */
export const panelViewOf = (input: {
  readonly answer: PanelAnswer | undefined;
  readonly error: Error | null;
  readonly last: LastRead | null;
}): { readonly view: PanelView; readonly stale: Notice | null } => {
  const { answer, error, last } = input;
  const transient =
    error !== null
      ? notice("danger", "Mend could not be read", error.message)
      : answer?.kind === "failed" && !losesAccess(answer)
        ? failureNotice(answer.code, answer.message)
        : null;
  if (transient !== null)
    return last === null
      ? { view: transient, stale: null }
      : {
          view: staleViewOf(last),
          stale: { ...transient, body: `${transient.body} Showing what Mend said at ${last.at}.` },
        };
  if (answer === undefined) return { view: { kind: "loading" }, stale: null };
  switch (answer.kind) {
    case "not-mend":
      return {
        view: notice(
          "muted",
          "Not a Mend agent",
          "This panel shows the Mend session behind a Mend agent. Start one with Mend as the agent.",
        ),
        stale: null,
      };
    case "no-cli":
      return {
        view: notice(
          "warning",
          "Mend's CLI is not on this machine",
          "Install mend on the machine Paseo's daemon runs on and sign in. Paseo starts Mend agents with it.",
          {
            link: { label: "Install mend", href: "https://docs.mend.run/getting-started/install/" },
          },
        ),
        stale: null,
      };
    case "failed":
      return { view: failureNotice(answer.code, answer.message), stale: null };
    case "status": {
      const { status } = answer;
      switch (status.state) {
        case "attached":
          return { view: sessionViewOf(status), stale: null };
        case "no-session":
          return {
            view: notice(
              "muted",
              "No session yet",
              "Your first prompt starts a Mend session from this folder. The agent runs in a Mend workspace, not on this machine.",
            ),
            stale: null,
          };
        case "gone":
          return {
            view: notice(
              "muted",
              "The session is gone",
              "Mend no longer has this session, or this login can no longer see it.",
            ),
            stale: null,
          };
      }
    }
  }
};

/** A status the panel keeps showing when a later read fails. */
export const attachedOf = (answer: PanelAnswer | undefined): StatusAttached | null =>
  answer?.kind === "status" && answer.status.state === "attached" ? answer.status : null;

/**
 * How often the panel reads the session again, in ms, or false to stop. It reads only while it is
 * mounted, and nothing while the app is in the background: a session at work every 5 s, a quiet
 * one every 30 s. Paseo knows the agent is at work the moment a prompt goes, before Mend's session
 * has started or says so, so its status counts too.
 */
export const refreshEveryOf = (input: {
  readonly appActive: boolean;
  /** Paseo's own word that the agent is at work: known before Mend's session says so. */
  readonly agentBusy: boolean;
  readonly answer: PanelAnswer | undefined;
}): number | false => {
  const { appActive, agentBusy, answer } = input;
  if (!appActive) return false;
  if (answer?.kind === "not-mend") return false;
  const attached = attachedOf(answer);
  const busy =
    agentBusy ||
    (attached !== null &&
      (attached.session.turnOpen ||
        attached.session.status === "starting" ||
        attached.session.status === "stopping" ||
        attached.session.status === "waiting"));
  return busy ? 5_000 : 30_000;
};

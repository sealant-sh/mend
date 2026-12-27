import { sharesControl, type AgentTurn, type Session } from "@mend/domain/workbench";
import { Result } from "effect";

import type { LandingNotStartedError, LandingReport } from "./landing.ts";

/**
 * `mend land` inside a session's workspace (docs/adr/0007-landing.md, "Surfaces"): the agent asks
 * Mend to land because the person asked it to publish. The request can only come from the
 * session's own workspace (its socket, or its channel token), and it lands only what the change's
 * owner asked for: the session must be theirs, and the turn under way must be one they sent.
 * Mend then lands as the Land panel does, with the owner's credentials, never force-pushing and
 * never moving the session's branch.
 */

/** Why `mend land` does not land for this session, or null when the change's owner is asking. */
export const workspaceLandRefusal = (input: {
  readonly session: Pick<
    Session,
    "ownerUserId" | "sharedControlEnabledAt" | "sharedControlUserIds"
  >;
  /** The change's owner (`Worktree.changeOwnerUserId`). */
  readonly changeOwnerUserId: string | null;
  /** The session's turns; the one running is the request the agent is answering. */
  readonly turns: ReadonlyArray<Pick<AgentTurn, "status" | "author">>;
  /**
   * The person whose process asked, in a person-layout executor (docs/adr/0016, decision 4); null
   * when the workspace itself asked (its socket, or its launch's token), as before.
   */
  readonly requestedBy?: string | null;
}): string | null => {
  const owner = input.changeOwnerUserId;
  if (owner === null) return "not landed · the change has no owner";
  if (input.session.ownerUserId !== owner) {
    return "not landed · only the change's owner lands it · this session is not theirs";
  }
  if (
    input.requestedBy !== undefined &&
    input.requestedBy !== null &&
    input.requestedBy !== owner
  ) {
    return "not landed · only the change's owner lands it · this process runs as someone else";
  }
  const running = input.turns.find((turn) => turn.status === "running");
  if (running !== undefined) {
    return running.author === owner
      ? null
      : "not landed · only the change's owner lands it · someone else sent this turn";
  }
  // A terminal session has no turns Mend reads: with shared control on, anyone may be typing.
  return !sharesControl(input.session)
    ? null
    : "not landed · shared control is on · the change's owner lands it from Mend";
};

const short = (sha: string): string => sha.slice(0, 7);

const words = (message: string | null): string => {
  const said = (message ?? "").replace(/\s+/g, " ").trim();
  return said === "" ? "no reason given" : said;
};

/**
 * What `mend land` prints for a landing that ran: the push and the pull request as observed,
 * then the pull request's URL on a line of its own. `landed` is false when the push was refused
 * or a step failed, so the helper exits 1 with the same lines.
 */
export const workspaceLandLines = (
  report: LandingReport,
): { readonly landed: boolean; readonly lines: ReadonlyArray<string> } => {
  const { landing, pullRequest } = report;
  if (landing.outcome === "refused") {
    return {
      landed: false,
      lines: [`push refused · ${landing.remoteBranch} · ${words(landing.message)}`],
    };
  }
  if (landing.pushedSha === null) {
    return { landed: false, lines: [`landing failed · ${words(landing.message)}`] };
  }
  const pushed = `pushed · ${landing.remoteBranch} · ${short(landing.pushedSha)}`;
  switch (pullRequest._tag) {
    case "opened":
    case "updated": {
      const { number, state, url } = pullRequest.pullRequest;
      return {
        landed: true,
        lines: [`${pushed} · pull request #${number} · ${state} · observed`, url],
      };
    }
    case "unavailable":
      return { landed: true, lines: [`${pushed} · ${pullRequest.reason}`] };
    case "failed":
      return {
        landed: false,
        lines: [`${pushed} · pull request step failed · ${words(pullRequest.message)}`],
      };
    case "off":
    case "not-reached":
      return { landed: true, lines: [pushed] };
  }
};

/**
 * What `mend land` prints for a worktree of several repositories (docs/adr/0032): each one's lines,
 * starting with its name. `landed` is false when any of them didn't land; one with nothing new
 * since its last landing has nothing left to do and is no failure, unless none had.
 */
export const worktreeLandLines = (
  results: ReadonlyArray<{
    readonly name: string | null;
    readonly result: Result.Result<LandingReport, LandingNotStartedError>;
  }>,
): { readonly landed: boolean; readonly lines: ReadonlyArray<string> } => {
  const said = results.map(({ name, result }) => {
    const outcome = Result.isSuccess(result)
      ? workspaceLandLines(result.success)
      : { landed: false, lines: [words(result.failure.message)] };
    const settled = Result.isFailure(result) && result.failure.reason === "nothing-new";
    const [first = "", ...rest] = outcome.lines;
    return {
      landed: outcome.landed,
      settled,
      lines: name === null ? outcome.lines : [`${name} · ${first}`, ...rest],
    };
  });
  return {
    landed: said.some(({ landed }) => landed) && said.every((each) => each.landed || each.settled),
    lines: said.flatMap(({ lines }) => lines),
  };
};

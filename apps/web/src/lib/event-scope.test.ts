import { MendEvent } from "@mend/api-contracts/events";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";

import { invalidationsFor } from "./event-scope.ts";
import { makeTrpcProxy } from "./trpc.ts";

const queryClient = new QueryClient();
const trpc = makeTrpcProxy(queryClient);

/** Every read a page holds open, named as the requests would be: `path(input)`. */
const nameOf = (key: QueryKey): string => {
  const [path, meta] = key;
  const input =
    typeof meta === "object" && meta !== null && "input" in meta ? JSON.stringify(meta.input) : "";
  return `${Array.isArray(path) ? path.join(".") : String(path)}(${input ?? ""})`;
};

const PROJECTS = Array.from({ length: 13 }, (_, n) => `p${n + 1}`);
const SESSIONS = ["s1", "s2", "s3", "s4", "s5"];

/** What a person's open tab holds live: the box's 13 projects, a few sessions and their reads. */
const OPEN: ReadonlyArray<QueryKey> = [
  trpc.sessions.inbox.queryKey(),
  trpc.sessions.listActive.queryKey(),
  trpc.projects.list.queryKey(),
  trpc.organizations.list.queryKey(),
  ...PROJECTS.map((id) => trpc.projects.detail.queryKey({ id })),
  ...SESSIONS.flatMap((id) => [
    trpc.sessions.detail.queryKey({ id }),
    trpc.sessions.pendingFollowUp.queryKey({ id }),
    trpc.screens.read.queryKey({ id }),
    trpc.landings.forSession.queryKey({ id }),
  ]),
  trpc.worktrees.list.queryKey({ projectId: "p1" }),
  trpc.worktrees.list.queryKey({ projectId: "p2" }),
  trpc.changes.comments.queryKey({ id: "c1" }),
  trpc.changes.comments.queryKey({ id: "c2" }),
];

let requests: Array<string> = [];
const unsubscribes: Array<() => void> = [];

/**
 * The same tab with the live reads that once polled: a screen's log, Executor calls, the waiting
 * line, ready workspaces, a clone's dialog, the queued sessions and the Boat key.
 */
const WITH_LIVE_READS: ReadonlyArray<QueryKey> = [
  ...OPEN,
  ...["s1", "s2"].flatMap((id) => [
    trpc.screens.log.queryKey({ id }),
    [...trpc.executor.calls.queryKey({ sessionId: id }), "history"],
    trpc.sessions.conversationWait.queryKey({ id }),
  ]),
  trpc.projects.hotSessionsStatus.queryKey({ id: "p1" }),
  trpc.projects.hotSessionsStatus.queryKey({ id: "p2" }),
  trpc.projects.adoption.queryKey({ id: "CLONE-1" }),
  trpc.projects.adoption.queryKey({ id: "clone-2" }),
  trpc.queuedSessions.list.queryKey(),
  trpc.boatKey.status.queryKey(),
];

const openTab = async (open: ReadonlyArray<QueryKey>) => {
  for (const queryKey of open) {
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => {
        requests.push(nameOf(queryKey));
        return {};
      },
      staleTime: Infinity,
    });
    unsubscribes.push(observer.subscribe(() => undefined));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  requests = [];
};

/** The requests one event sends from that tab. */
const requestsFor = async (
  event: Parameters<typeof invalidationsFor>[0],
  open: ReadonlyArray<QueryKey> = OPEN,
) => {
  await openTab(open);
  await Promise.all(
    invalidationsFor(event, trpc).map((filter) => queryClient.invalidateQueries(filter)),
  );
  return requests.toSorted();
};

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  queryClient.clear();
});

describe("what one event reads again, from a tab holding 13 projects and 5 sessions", () => {
  it("a session's status: that session's reads, its project's page and the live list", async () => {
    expect(await requestsFor({ type: "session", sessionId: "s1", projectId: "p1" })).toEqual([
      'projects.detail({"id":"p1"})',
      'screens.read({"id":"s1"})',
      'sessions.detail({"id":"s1"})',
      "sessions.listActive()",
      'sessions.pendingFollowUp({"id":"s1"})',
    ]);
  });

  it("a turn, an item or a request: that session's reads and its landing, no project", async () => {
    expect(
      await requestsFor({ type: "agent-conversation", sessionId: "s2", projectId: "p1" }),
    ).toEqual([
      'landings.forSession({"id":"s2"})',
      'screens.read({"id":"s2"})',
      'sessions.detail({"id":"s2"})',
      'sessions.pendingFollowUp({"id":"s2"})',
    ]);
  });

  it("a worktree: its project's worktree list and page", async () => {
    expect(await requestsFor({ type: "worktree", worktreeId: "w1", projectId: "p2" })).toEqual([
      'projects.detail({"id":"p2"})',
      'worktrees.list({"projectId":"p2"})',
    ]);
  });

  it("a review comment: that change's comments, its worktree list and its project", async () => {
    expect(
      await requestsFor({
        type: "review-comment",
        changeId: "c1",
        worktreeId: "w1",
        projectId: "p1",
      }),
    ).toEqual([
      'changes.comments({"id":"c1"})',
      'projects.detail({"id":"p1"})',
      'worktrees.list({"projectId":"p1"})',
    ]);
  });

  it("a project's setting: that project's page and the project list", async () => {
    expect(await requestsFor({ type: "project", projectId: "p7" })).toEqual([
      'projects.detail({"id":"p7"})',
      "projects.list()",
    ]);
  });

  it("an organization's membership: the lists of what a person sees, no project's detail", async () => {
    expect(await requestsFor({ type: "organization" })).toEqual([
      "organizations.list()",
      "projects.list()",
      "sessions.listActive()",
    ]);
  });

  it("never reads more than one project's detail, nor the inbox's list, for any event but a resync", async () => {
    for (const type of [
      "project",
      "session",
      "agent-conversation",
      "session-process",
      "worktree",
      "session-change",
      "review-comment",
      "organization",
      "session-progress",
      "shared-control-off",
      "user",
      "screen",
      "executor-call",
      "conversation-wait",
      "hot-workspaces",
      "adoption",
      "queued-session",
      "boat-key",
    ]) {
      const sent = await requestsFor({
        type,
        sessionId: "s1",
        projectId: "p1",
        worktreeId: "w1",
        changeId: "c1",
      });
      expect(sent.filter((name) => name.startsWith("projects.detail")).length).toBeLessThanOrEqual(
        1,
      );
      expect(sent).not.toContain("sessions.inbox()");
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
      queryClient.clear();
    }
  });
});

describe("what the pointers that replaced polls read again", () => {
  const live = (event: Parameters<typeof invalidationsFor>[0]) =>
    requestsFor(event, WITH_LIVE_READS);

  it("a screen: that session's screen and its log, nothing else", async () => {
    expect(await live({ type: "screen", sessionId: "s1", projectId: "p1" })).toEqual([
      'screens.log({"id":"s1"})',
      'screens.read({"id":"s1"})',
    ]);
  });

  it("an Executor call: that session's calls", async () => {
    expect(await live({ type: "executor-call", sessionId: "s2", projectId: "p1" })).toEqual([
      'executor.calls({"sessionId":"s2"})',
    ]);
  });

  it("a waiting line: that session's line", async () => {
    expect(await live({ type: "conversation-wait", sessionId: "s1", projectId: "p1" })).toEqual([
      'sessions.conversationWait({"id":"s1"})',
    ]);
  });

  it("ready workspaces: that project's", async () => {
    expect(await live({ type: "hot-workspaces", projectId: "p2" })).toEqual([
      'projects.hotSessionsStatus({"id":"p2"})',
    ]);
  });

  it("a clone: its dialog, whatever case the page keyed it in, and the sessions queued behind it", async () => {
    // The server keeps the key in lower case; a page holds it as it made it.
    expect(await live({ type: "adoption", adoptionId: "clone-1", userId: "u1" })).toEqual([
      'projects.adoption({"id":"CLONE-1"})',
      "queuedSessions.list()",
    ]);
  });

  it("a queued session: the queue; a Boat key's check: the key", async () => {
    expect(await live({ type: "queued-session", queuedSessionId: "q1", userId: "u1" })).toEqual([
      "queuedSessions.list()",
    ]);
    expect(await live({ type: "boat-key", organizationId: "o1" })).toEqual(["boatKey.status()"]);
  });
});

/**
 * The types a workbench read never follows, each read elsewhere or nowhere: `user` and
 * `sign-in-organization` by the stream's own switch, `session-progress` by the pages that show
 * live lines, `opened` by the stream, the retired queue's pointers by nothing, and
 * `worktree-capture` by a client that keeps a copy of a session's files (`mend acp`, ADR 0029):
 * the change the web shows moves with `session-change`.
 */
const READ_ELSEWHERE = new Set([
  "user",
  "sign-in-organization",
  "session-progress",
  "opened",
  "issue",
  "run",
  "run-progress",
  "brief",
  "brief-comment",
  "worktree-capture",
]);

describe("every pointer the contract carries", () => {
  it("reads something on the web, or is named as read elsewhere", () => {
    for (const type of Object.keys(MendEvent.cases)) {
      const reads = invalidationsFor(
        {
          type,
          sessionId: "s1",
          projectId: "p1",
          worktreeId: "w1",
          changeId: "c1",
          organizationId: "o1",
          adoptionId: "a1",
        },
        trpc,
      );
      expect(
        reads.length > 0 || READ_ELSEWHERE.has(type),
        `${type} reads nothing on the web and is not named as read elsewhere`,
      ).toBe(true);
    }
  });

  it("shared control turned off: that session's reads and its project's page", async () => {
    expect(
      await requestsFor({ type: "shared-control-off", sessionId: "s1", projectId: "p1" }),
    ).toEqual([
      'projects.detail({"id":"p1"})',
      'screens.read({"id":"s1"})',
      'sessions.detail({"id":"s1"})',
      'sessions.pendingFollowUp({"id":"s1"})',
    ]);
  });
});

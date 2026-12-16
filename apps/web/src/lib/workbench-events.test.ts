import { describe, expect, it, vi } from "vitest";

import type { WorkbenchEventDto } from "#/lib/api";
import { LINGER_MS, makeWorkbenchStream, type WorkbenchStreamMember } from "#/lib/workbench-events";

/** A stand-in for the shared client: each subscription, where it resumed from, and a way to speak. */
const world = () => {
  const sources: Array<{
    closed: boolean;
    closes: number;
    readonly lastEventId: string | undefined;
    readonly refuse: () => void;
    readonly say: (event: WorkbenchEventDto, id?: string) => void;
  }> = [];
  const timers = new Map<
    number,
    { readonly run: () => void; readonly ms: number; readonly at: number }
  >();
  const cancelled: Array<number> = [];
  const focusListeners = new Set<() => void>();
  const focusCallbacks: Array<() => void> = [];
  const resumeListeners = new Set<() => void>();
  let clock = 0;
  let nextTimer = 1;
  const stream = makeWorkbenchStream({
    connect: (on) => {
      const entry = {
        closed: false,
        closes: 0,
        lastEventId: on.lastEventId,
        refuse: () => {
          entry.closed = true;
          on.stopped();
        },
        say: (event: WorkbenchEventDto, id?: string) => on.message(event, id),
      };
      sources.push(entry);
      return {
        close: () => {
          entry.closed = true;
          entry.closes += 1;
        },
      };
    },
    later: (run, ms) => {
      const id = nextTimer++;
      timers.set(id, { run, ms, at: clock + ms });
      return id;
    },
    cancel: (handle) => {
      cancelled.push(handle);
      timers.delete(handle);
    },
    onFocus: (run) => {
      focusListeners.add(run);
      focusCallbacks.push(run);
      return () => void focusListeners.delete(run);
    },
    onResume: (run) => {
      resumeListeners.add(run);
      return () => void resumeListeners.delete(run);
    },
    now: () => clock,
  });
  const advance = (ms: number) => {
    const until = clock + ms;
    while (true) {
      const next = [...timers]
        .filter(([, timer]) => timer.at <= until)
        .toSorted((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (next === undefined) break;
      const [id, timer] = next;
      clock = timer.at;
      timers.delete(id);
      timer.run();
    }
    clock = until;
  };
  const elapse = () =>
    advance(Math.max(0, ...[...timers.values()].map((timer) => timer.at - clock)));
  const focus = () => {
    for (const run of focusListeners) run();
  };
  /** The network came back, or the machine woke from sleep. */
  const resume = () => {
    for (const run of resumeListeners) run();
  };
  return {
    stream,
    sources,
    timers,
    cancelled,
    focusListeners,
    focusCallbacks,
    resumeListeners,
    advance,
    elapse,
    focus,
    resume,
  };
};

const RESYNC: WorkbenchEventDto = { type: "resync" };

const member = (log: Array<string>, name: string): WorkbenchStreamMember => ({
  apply: (event) => void log.push(`apply:${name}:${event.type}`),
  reconnected: () => void log.push(`reconnected:${name}`),
  opened: (askedAt) => void log.push(`opened:${name}:${askedAt}`),
  onEvent: (event) => void log.push(`event:${name}:${event.type}`),
});

const ACCESS: WorkbenchEventDto = { type: "user", userId: "carol", facet: "access" };

describe("the tab's one event stream", () => {
  it("re-reads nothing when the tab's first stream opens, its page having just read", () => {
    const { stream, sources } = world();
    const log: Array<string> = [];
    stream.join(member(log, "shell"));
    stream.join(member(log, "page"));
    sources[0]?.say({ type: "opened" }, "1");
    expect(log).toEqual([]);
  });

  it("re-reads what was read before a later stream was asked for, once it is subscribed", () => {
    const { stream, sources, advance, elapse } = world();
    const log: Array<string> = [];
    const leave = stream.join(member(log, "shell"));
    sources[0]?.say({ type: "opened" }, "1");
    leave();
    elapse();
    expect(sources[0]?.closed).toBe(true);
    advance(500);
    stream.join(member(log, "shell"));
    stream.join(member(log, "page"));
    advance(40);
    sources[1]?.say({ type: "opened" }, "1");
    // The first member re-reads, from the time the stream was asked for; no page hears it.
    expect(log).toEqual([`opened:shell:${LINGER_MS + 500}`]);
  });

  it("is one connection for the shell and the page, re-reading once per event and telling each", () => {
    const { stream, sources } = world();
    const log: Array<string> = [];
    stream.join(member(log, "shell"));
    stream.join(member(log, "page"));
    expect(sources).toHaveLength(1);
    sources[0]?.say({ type: "project", projectId: "p1" });
    expect(log).toEqual(["apply:shell:project", "event:shell:project", "event:page:project"]);
  });

  it("reaches a page with no listener of its own through the shell, Settings among them", () => {
    const { stream, sources } = world();
    const heard: Array<WorkbenchEventDto> = [];
    // The shell's member is the only one on Settings; its apply walks to sign-in with the reason.
    stream.join({
      apply: (event) => void heard.push(event),
      reconnected: () => {},
      opened: () => {},
      onEvent: undefined,
    });
    sources[0]?.say(ACCESS);
    expect(heard).toEqual([ACCESS]);
    // Nothing more is said to a removed account: the stream ends.
    expect(sources[0]?.closed).toBe(true);
  });

  // SLNT-1644: the server says `sign-ins` only to a page whose own sign-in ended.
  it("ends when this page's sign-in ended, and is not opened again on its own", () => {
    const { stream, sources, timers } = world();
    const heard: Array<WorkbenchEventDto> = [];
    stream.join({
      apply: (event) => void heard.push(event),
      reconnected: () => {},
      opened: () => {},
      onEvent: undefined,
    });
    const signedOut: WorkbenchEventDto = { type: "user", userId: "carol", facet: "sign-ins" };
    sources[0]?.say(signedOut);
    expect(heard).toEqual([signedOut]);
    expect(sources[0]?.closed).toBe(true);
    expect(timers.size).toBe(0);
  });

  it("outlives a navigation, and closes a beat after its last member leaves", () => {
    const { stream, sources, timers, elapse } = world();
    const log: Array<string> = [];
    const leave = stream.join(member(log, "old"));
    leave();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([LINGER_MS]);
    stream.join(member(log, "new"));
    elapse();
    expect(sources).toHaveLength(1);
    expect(sources[0]?.closed).toBe(false);
    const leaveLast = stream.join(member(log, "other"));
    leaveLast();
    expect(sources[0]?.closed).toBe(false);
  });

  it("closes when nobody joins again within the beat", () => {
    const { stream, sources, elapse } = world();
    const leave = stream.join(member([], "only"));
    leave();
    elapse();
    expect(sources[0]?.closed).toBe(true);
  });

  it("closes at once when told to, leaving no timer or focus listener behind", () => {
    const { stream, sources, timers, focusListeners } = world();
    const leave = stream.join(member([], "only"));
    leave();
    stream.close();
    expect(sources[0]?.closed).toBe(true);
    expect(timers.size).toBe(0);
    expect(focusListeners.size).toBe(0);
  });

  it("re-reads once for each resync, never the first open, across shared members", () => {
    const { stream, sources } = world();
    const log: Array<string> = [];
    const leaveShell = stream.join(member(log, "shell"));
    stream.join(member(log, "page"));
    expect(sources).toHaveLength(1);
    expect(sources[0]?.lastEventId).toBeUndefined();
    sources[0]?.say({ type: "project", projectId: "p1" }, "1");
    expect(log).toEqual(["apply:shell:project", "event:shell:project", "event:page:project"]);

    // The shared client reconnected; the server opens again with a resync, read once, not applied.
    log.length = 0;
    sources[0]?.say(RESYNC, "1");
    expect(log).toEqual(["reconnected:shell", "event:shell:resync", "event:page:resync"]);

    leaveShell();
    log.length = 0;
    sources[0]?.say(RESYNC, "2");
    expect(log).toEqual(["reconnected:page", "event:page:resync"]);
    expect(sources).toHaveLength(1);
  });

  it("subscribes a refused stream again on the bounded ladder, from where it got to", () => {
    const { stream, sources, timers, advance } = world();
    stream.join(member([], "shell"));
    sources[0]?.say({ type: "project", projectId: "p1" }, "4");

    for (const [index, delay] of [3_000, 4_000, 8_000, 16_000, 16_000].entries()) {
      sources[index]?.refuse();
      expect([...timers.values()].map((timer) => timer.ms)).toEqual([delay]);
      advance(delay - 1);
      expect(sources).toHaveLength(index + 1);
      advance(1);
      expect(sources).toHaveLength(index + 2);
      expect(sources[index + 1]?.lastEventId).toBe("4");
      expect(timers.size).toBe(0);
    }

    // A frame resets the ladder.
    sources[5]?.say(RESYNC, "1");
    sources[5]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([3_000]);
    advance(3_000);
    expect(sources[6]?.lastEventId).toBe("1");

    // A callback of a replaced subscription cannot affect its successor.
    sources[0]?.refuse();
    expect(timers.size).toBe(0);
    expect(sources).toHaveLength(7);
  });

  it("resumes a stream refused before any frame from 0, so the server says resync", () => {
    const { stream, sources, advance } = world();
    stream.join(member([], "shell"));
    sources[0]?.refuse();
    advance(3_000);
    expect(sources[1]?.lastEventId).toBe("0");
  });

  it("ignores focus on a healthy stream and subscribes a refused one again at once", () => {
    const { stream, sources, timers, cancelled, focusListeners, advance, focus } = world();
    stream.join(member([], "shell"));
    stream.join(member([], "page"));
    expect(focusListeners.size).toBe(1);
    focus();
    expect(sources).toHaveLength(1);

    sources[0]?.refuse();
    const [retry] = timers.keys();
    expect(retry).toBeDefined();
    advance(100);
    focus();
    expect(cancelled).toEqual([retry]);
    expect(timers.size).toBe(0);
    expect(sources).toHaveLength(2);
    advance(3_000);
    expect(sources).toHaveLength(2);

    sources[1]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([3_000]);
  });

  it("cancels backoff and focus after the last unsubscribe, ignoring queued old callbacks", () => {
    const { stream, sources, timers, cancelled, focusListeners, focusCallbacks, advance, focus } =
      world();
    const log: Array<string> = [];
    const leave = stream.join(member(log, "departed"));
    sources[0]?.say({ type: "project", projectId: "p1" }, "3");
    log.length = 0;
    sources[0]?.refuse();
    const [retry] = timers.keys();
    expect(retry).toBeDefined();
    leave();
    advance(LINGER_MS - 1);
    expect(focusListeners.size).toBe(1);
    advance(1);
    expect(cancelled).toEqual([retry]);
    expect(timers.size).toBe(0);
    expect(focusListeners.size).toBe(0);

    sources[0]?.say(RESYNC, "4");
    sources[0]?.refuse();
    focusCallbacks[0]?.();
    focus();
    advance(16_000);
    expect(sources).toHaveLength(1);
    expect(timers.size).toBe(0);
    expect(log).toEqual([]);

    const leaveNew = stream.join(member(log, "new"));
    expect(sources).toHaveLength(2);
    // A fresh subscription reads everything as it opens: it resumes from nowhere.
    expect(sources[1]?.lastEventId).toBeUndefined();
    sources[0]?.say(RESYNC, "5");
    expect(log).toEqual([]);
    leaveNew();
    advance(LINGER_MS);
    expect(sources[1]?.closed).toBe(true);
    expect(focusListeners.size).toBe(0);
  });

  it("focus resets the retry ladder before the replacement has heard anything", () => {
    const { stream, sources, timers, advance, focus } = world();
    stream.join(member([], "shell"));
    sources[0]?.refuse();
    advance(3_000);
    sources[1]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([4_000]);

    focus();
    expect(sources).toHaveLength(3);
    expect(timers.size).toBe(0);
    sources[2]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([3_000]);
    advance(3_000);
    expect(sources).toHaveLength(4);
  });

  // Back online, or awake after a sleep, the open connection is likely dead and its client would
  // learn so only at its 60-second idle timeout: inbox and session status stayed stale until then.
  it("subscribes again at once on a resume, from where it got to, and re-reads on the resync", () => {
    const { stream, sources, timers, advance, resume } = world();
    const log: Array<string> = [];
    stream.join(member(log, "shell"));
    sources[0]?.say({ type: "project", projectId: "p1" }, "7");
    log.length = 0;

    resume();
    expect(sources).toHaveLength(2);
    expect(sources[0]?.closed).toBe(true);
    expect(sources[1]?.lastEventId).toBe("7");
    // What the old connection says after it was replaced is nobody's.
    sources[0]?.say(RESYNC, "8");
    expect(log).toEqual([]);
    sources[1]?.say(RESYNC, "9");
    expect(log).toEqual(["reconnected:shell", "event:shell:resync"]);

    // A refused stream waiting on its ladder is subscribed again now, with the ladder reset.
    sources[1]?.refuse();
    advance(3_000);
    sources[2]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([4_000]);
    resume();
    expect(timers.size).toBe(0);
    expect(sources).toHaveLength(4);
    sources[3]?.refuse();
    expect([...timers.values()].map((timer) => timer.ms)).toEqual([3_000]);
  });

  it("stops listening for resumes once the stream closes", () => {
    const { stream, sources, resumeListeners, resume } = world();
    stream.join(member([], "shell"));
    expect(resumeListeners.size).toBe(1);
    stream.close();
    expect(resumeListeners.size).toBe(0);
    resume();
    expect(sources).toHaveLength(1);
  });
});

describe("a reconnect", () => {
  it("reads the session, the inbox and every other event-backed read again", async () => {
    const { QueryClient } = await import("@tanstack/react-query");
    const { makeTrpcProxy } = await import("#/lib/trpc");
    const { refreshAfterReconnect } = await import("#/lib/workbench-events");
    const queryClient = new QueryClient();
    const trpc = makeTrpcProxy(queryClient);
    const keys = [
      trpc.sessions.inbox.queryKey(),
      trpc.sessions.inboxMarks.queryKey(),
      trpc.sessions.detail.queryKey({ id: "s-1" }),
      trpc.changes.stats.queryKey({ id: "c-1" }),
      trpc.projects.list.queryKey(),
      // Saved on another device while this one's stream was down.
      trpc.platform.appearance.queryKey(),
      trpc.platform.automation.queryKey(),
      // A phone paired, or an access key made, meanwhile.
      trpc.devices.list.queryKey(),
      trpc.accessKeys.list.queryKey(),
      // The reads that once polled: their pointers may be among those the stream missed.
      trpc.screens.log.queryKey({ id: "s-1" }),
      [...trpc.executor.calls.queryKey({ sessionId: "s-1" }), "history"],
      trpc.sessions.conversationWait.queryKey({ id: "s-1" }),
      trpc.projects.hotSessionsStatus.queryKey({ id: "p-1" }),
      trpc.projects.adoption.queryKey({ id: "clone-1" }),
      trpc.queuedSessions.list.queryKey(),
      trpc.git.access.queryKey(),
      trpc.boatKey.status.queryKey(),
      trpc.services.list.queryKey({ all: true }),
      trpc.worktrees.previews.queryKey({ id: "w-1" }),
      // What a live `accounts` pointer re-reads: a login connected in a terminal meanwhile.
      trpc.github.status.queryKey(),
      trpc.platform.agentLogins.queryKey(),
      trpc.platform.messageSettings.queryKey(),
      trpc.platform.settleSettings.queryKey(),
    ];
    for (const key of keys) queryClient.setQueryData([...key], { held: true });
    // The review a tab opened is pinned to its slice; a reconnect must not open another.
    queryClient.setQueryData(["change", "c-1", "review-open", "key"], { held: true });
    refreshAfterReconnect(queryClient, trpc);
    for (const key of keys) expect(queryClient.getQueryState([...key])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["change", "c-1", "review-open", "key"])?.isInvalidated).toBe(
      false,
    );
  });

  // Back on /welcome/first-project after more than a second on the step before it, the page
  // re-reads its stale list while the route's loader reads it too, and the new stream's `opened`
  // re-read lands on that read. A `resync` re-reads through the same filters.
  it.each([
    ["opened", 1_000],
    ["resync", undefined],
  ] as const)(
    "lets a read under way finish for every reader on %s, then reads once more after it",
    async (_, readBefore) => {
      const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
      const { makeTrpcProxy } = await import("#/lib/trpc");
      const { refreshAfterReconnect } = await import("#/lib/workbench-events");
      const queryClient = new QueryClient();
      const trpc = makeTrpcProxy(queryClient);
      const queryKey = trpc.projects.list.queryKey();
      const answers: Array<(projects: ReadonlyArray<string>) => void> = [];
      const queryFn = () =>
        new Promise<ReadonlyArray<string>>((resolve) => void answers.push(resolve));
      // Read on the first visit, long enough ago to be stale.
      queryClient.setQueryData(queryKey, [], { updatedAt: 1 });
      // The page mounts on the cached match and re-reads the stale list…
      const page = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: 5_000 });
      const unsubscribe = page.subscribe(() => undefined);
      // …while the route's loader, running beside it, reads the same list.
      const loader = queryClient.fetchQuery({ queryKey, queryFn });
      refreshAfterReconnect(queryClient, trpc, readBefore === undefined ? undefined : Date.now());
      expect(answers).toHaveLength(1);
      answers[0]?.(["p-1"]);
      await expect(loader).resolves.toEqual(["p-1"]);
      // That read may have been answered before what the stream missed: it is read once more,
      // and the list settles on the newer answer rather than the one under way.
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]?.(["p-1", "p-2"]);
      await vi.waitFor(() => expect(queryClient.getQueryData(queryKey)).toEqual(["p-1", "p-2"]));
      expect(answers).toHaveLength(2);
      unsubscribe();
    },
  );
});

describe("an event pointer", () => {
  // A pointer restarts a read under way, so a loader that joined that read while its page
  // re-read the same list must follow the restart, not fail the route with `CancelledError`.
  it("hands a loader that joined the read under way the read it restarts", async () => {
    const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
    const { makeTrpcProxy } = await import("#/lib/trpc");
    const { invalidationsFor } = await import("#/lib/event-scope");
    const queryClient = new QueryClient();
    const trpc = makeTrpcProxy(queryClient);
    const queryKey = trpc.projects.list.queryKey();
    const answers: Array<(projects: ReadonlyArray<string>) => void> = [];
    const queryFn = () =>
      new Promise<ReadonlyArray<string>>((resolve) => void answers.push(resolve));
    queryClient.setQueryData(queryKey, [], { updatedAt: 1 });
    const page = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: 5_000 });
    const unsubscribe = page.subscribe(() => undefined);
    const loader = queryClient.fetchQuery({ queryKey, queryFn });
    // A project renamed elsewhere, with the default `cancelRefetch` the stream's `apply` uses.
    for (const filter of invalidationsFor({ type: "project", projectId: "p-1" }, trpc))
      void queryClient.invalidateQueries(filter);
    expect(answers).toHaveLength(2);
    answers[0]?.(["p-1"]);
    answers[1]?.(["p-1 renamed"]);
    await expect(loader).resolves.toEqual(["p-1 renamed"]);
    unsubscribe();
  });
});

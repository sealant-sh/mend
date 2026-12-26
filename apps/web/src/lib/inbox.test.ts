import { ChangeId, ProjectId, SessionId, WorktreeId } from "@mend/domain";
import { describe, expect, it } from "vitest";

import type { SessionInboxRowDto } from "./api.ts";
import {
  activityDetail,
  age,
  askDetail,
  collapseMapChanges,
  DEFAULT_INBOX_FILTERS,
  DEFAULT_INBOX_FOLDS,
  groupRows,
  inboxRows,
  type InboxMark,
  matchesFilters,
  railRows,
  rowStatus,
  sharedWith,
} from "./inbox.ts";
import { parseInboxFilters, parseInboxFolds, parseSidebarExpanded } from "./ui-prefs.ts";

const now = new Date("2026-11-18T14:00:00");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const DAYS = 24 * 60;

type Status = SessionInboxRowDto["session"]["status"];

const row = (
  id: string,
  status: Status,
  extra: {
    readonly updated?: Date;
    readonly owner?: string;
    readonly project?: string;
    readonly worktree?: string;
    readonly change?: {
      readonly id: string;
      readonly comments?: number;
      readonly followUp?: boolean;
      /** How many files the server counted; unset is a change it hasn't counted. */
      readonly files?: number;
    };
    readonly ask?: SessionInboxRowDto["ask"];
    readonly imported?: boolean;
    readonly activity?: SessionInboxRowDto["activity"];
    readonly asks?: ReadonlyArray<string>;
    readonly turnOpen?: boolean;
    readonly lastNewAt?: Date | null;
  } = {},
): SessionInboxRowDto => ({
  session: {
    id: SessionId.make(id),
    projectId: ProjectId.make(extra.project ?? "web"),
    worktreeId: WorktreeId.make(extra.worktree ?? `wt-${id}`),
    harness: "codex",
    label: null,
    branch: `mend/${id}`,
    status,
    ownerUserId: extra.owner ?? "ada",
    sharedControlEnabledAt: null,
    sharedControlUserIds: [],
    startedAt: minutesAgo(30),
    settledAt: null,
    createdAt: minutesAgo(30),
    updatedAt: extra.updated ?? minutesAgo(5),
    importedConversationWaiting: extra.imported ?? false,
  },
  projectName: extra.project ?? "web",
  title: `Session ${id}`,
  annotation:
    extra.change === undefined
      ? null
      : {
          changeId: ChangeId.make(extra.change.id),
          totalComments: extra.change.comments ?? 0,
          pendingFollowUp: extra.change.followUp ?? false,
          liveServices: 0,
          currentAgent: null,
          fileCount: extra.change.files ?? null,
        },
  ask: extra.ask ?? null,
  worktreeName: null,
  failure: null,
  activity: extra.activity ?? null,
  ...(extra.turnOpen === undefined ? {} : { turnOpen: extra.turnOpen }),
  ...(extra.lastNewAt === undefined ? {} : { lastNewAt: extra.lastNewAt }),
  ...(extra.asks === undefined
    ? {}
    : {
        sharedControlAsks: extra.asks.map((userId) => ({
          userId,
          state: "asked" as const,
          askedAt: minutesAgo(2),
          grantedAt: null,
          grantedByUserId: null,
        })),
      }),
});

/** A change with files, for a session that ended. */
const files = (id: string) => ({ change: { id: `c-${id}`, files: 2 } });

const place = (
  rows: ReadonlyArray<SessionInboxRowDto>,
  options: { readonly marks?: ReadonlyArray<InboxMark> } = {},
) =>
  Object.fromEntries(
    inboxRows({ rows, marks: options.marks ?? [], now }).map((each) => [
      each.session.id,
      each.group,
    ]),
  );

describe("the inbox's groups", () => {
  it("puts a waiting session under Waiting on you, a live one under Running, an ended change with files under To review", () => {
    expect(
      place([
        row("asks", "waiting"),
        row("works", "running"),
        row("starts", "starting"),
        row("saves", "stopping"),
        row("ended", "completed", { change: { id: "c-ended", files: 2 } }),
      ]),
    ).toEqual({
      asks: "waiting",
      works: "running",
      starts: "running",
      saves: "running",
      ended: "review",
    });
  });

  it("puts an ended session under To review when it changed files or failed, and under Done when it ended well with none", () => {
    expect(
      place([
        row("completed-files", "completed", { change: { id: "c-1", files: 3 } }),
        row("completed-none", "completed", { change: { id: "c-2", files: 0 } }),
        row("stopped-files", "stopped", { change: { id: "c-3", files: 1 } }),
        row("stopped-none", "stopped", { change: { id: "c-4", files: 0 } }),
        row("failed-files", "failed", { change: { id: "c-5", files: 1 } }),
        row("failed-none", "failed", { change: { id: "c-6", files: 0 } }),
      ]),
    ).toEqual({
      "completed-files": "review",
      "completed-none": "done",
      "stopped-files": "review",
      "stopped-none": "done",
      "failed-files": "review",
      // A failure is never filed away unseen.
      "failed-none": "review",
    });
  });

  it("keeps an ended session whose files weren't counted under To review, so no change is hidden", () => {
    expect(place([row("uncounted", "stopped", { change: { id: "c-u" } })])).toEqual({
      uncounted: "review",
    });
  });

  it("says Failed in red", () => {
    const [failed] = inboxRows({
      rows: [row("failed", "failed", { change: { id: "c-f", files: 1 } })],
      marks: [],
      now,
    });
    if (failed === undefined) throw new Error("no failed row");
    expect(rowStatus(failed, now)).toEqual({ word: "Failed", failed: true });
  });

  it("files an ended session under Done once someone commented on its change, or it ended a week ago", () => {
    expect(
      place([
        row("commented", "completed", { change: { id: "c-1", comments: 2, files: 4 } }),
        row("old", "completed", { change: { id: "c-2", files: 4 }, updated: minutesAgo(8 * DAYS) }),
        row("nothing", "stopped"),
      ]),
    ).toEqual({ commented: "done", old: "done", nothing: "done" });
  });

  it("keeps a session that replied under Running until it ends, whatever its change, saying Replied", () => {
    const rows = [
      row("changed", "idle", { change: { id: "c-changed", files: 3 } }),
      row("clean", "idle", { change: { id: "c-clean", files: 0 } }),
      row("between", "running", { change: { id: "c-between", files: 2 }, turnOpen: false }),
      row("working", "running", { turnOpen: true }),
    ];
    expect(place(rows)).toEqual({
      changed: "running",
      clean: "running",
      between: "running",
      working: "running",
    });
    const words = Object.fromEntries(
      inboxRows({ rows, marks: [], now }).map((each) => [
        each.session.id,
        rowStatus(each, now).word,
      ]),
    );
    expect(words).toEqual({
      changed: "Replied",
      clean: "Replied",
      between: "Replied",
      working: "Running",
    });
  });

  it("keeps a follow-up that wasn't sent under To review, and says so", () => {
    const [kept] = inboxRows({
      rows: [row("follow", "completed", { change: { id: "c-1", comments: 1, followUp: true } })],
      marks: [],
      now,
    });
    expect(kept?.group).toBe("review");
    if (kept === undefined) throw new Error("no row");
    expect(rowStatus(kept, now).word).toBe("Follow-up not sent");
  });

  it("puts a change away when its newest session is marked done: an older one doesn't take its place", () => {
    expect(
      place(
        [
          row("older", "completed", {
            change: { id: "shared", files: 1 },
            updated: minutesAgo(20),
          }),
          row("newer", "completed", { change: { id: "shared", files: 1 }, updated: minutesAgo(2) }),
        ],
        {
          marks: [{ sessionId: "newer", state: "settled", snoozedUntil: null, markedAt: now }],
        },
      ),
    ).toEqual({ newer: "done", older: "done" });
  });

  it("lists one To review row per change, the newest session's", () => {
    expect(
      place([
        row("older", "completed", { change: { id: "shared", files: 1 }, updated: minutesAgo(20) }),
        row("newer", "completed", { change: { id: "shared", files: 1 }, updated: minutesAgo(2) }),
      ]),
    ).toEqual({ newer: "review", older: "done" });
  });

  it("follows the person's marks once the session has ended: done stays done, a snooze holds until its time, a kept session stays to review", () => {
    const marks: ReadonlyArray<InboxMark> = [
      { sessionId: "done", state: "settled", snoozedUntil: null, markedAt: minutesAgo(1) },
      { sessionId: "later", state: "snoozed", snoozedUntil: minutesAgo(-60), markedAt: now },
      { sessionId: "back", state: "snoozed", snoozedUntil: minutesAgo(1), markedAt: now },
      { sessionId: "kept", state: "inbox", snoozedUntil: null, markedAt: now },
    ];
    expect(
      place(
        [
          row("done", "completed", files("done")),
          row("later", "stopped", files("later")),
          row("back", "stopped", files("back")),
          row("kept", "stopped"),
        ],
        { marks },
      ),
    ).toEqual({ done: "done", later: "snoozed", back: "review", kept: "review" });
  });

  it("puts a running session under Running whatever the person marked, the owner's case", () => {
    const marks: ReadonlyArray<InboxMark> = [
      { sessionId: "marked", state: "settled", snoozedUntil: null, markedAt: now },
      { sessionId: "snoozed", state: "snoozed", snoozedUntil: minutesAgo(-60), markedAt: now },
    ];
    expect(place([row("marked", "running"), row("snoozed", "idle")], { marks })).toEqual({
      marked: "running",
      snoozed: "running",
    });
  });

  it("lets a done or snooze mark lapse once the session runs again or asks something new", () => {
    const marks: ReadonlyArray<InboxMark> = [
      { sessionId: "resumed", state: "settled", snoozedUntil: null, markedAt: minutesAgo(20) },
      {
        sessionId: "asked",
        state: "snoozed",
        snoozedUntil: minutesAgo(-60),
        markedAt: minutesAgo(20),
      },
      {
        sessionId: "fresh",
        state: "snoozed",
        snoozedUntil: minutesAgo(-60),
        markedAt: minutesAgo(1),
      },
    ];
    expect(
      place(
        [
          // Marked done, then a message resumed it, and it ended again with files.
          row("resumed", "stopped", { change: { id: "c-r", files: 1 }, lastNewAt: minutesAgo(10) }),
          // Snoozed, then the agent asked something new.
          row("asked", "waiting", { lastNewAt: minutesAgo(10) }),
          // Snoozed after it asked: the snooze holds.
          row("fresh", "waiting", { lastNewAt: minutesAgo(10) }),
        ],
        { marks },
      ),
    ).toEqual({ resumed: "review", asked: "waiting", fresh: "snoozed" });
  });

  it("says when a snoozed row comes back, and what happened on a row marked done", () => {
    const rows = inboxRows({
      rows: [row("later", "stopped"), row("tomorrow", "waiting"), row("done", "completed")],
      marks: [
        {
          sessionId: "later",
          state: "snoozed",
          snoozedUntil: new Date("2026-11-18T18:00:00"),
          markedAt: now,
        },
        {
          sessionId: "tomorrow",
          state: "snoozed",
          snoozedUntil: new Date("2026-11-19T09:00:00"),
          markedAt: now,
        },
        { sessionId: "done", state: "settled", snoozedUntil: null, markedAt: now },
      ],
      now,
    });
    const word = (id: string) => {
      const found = rows.find((each) => each.session.id === id);
      if (found === undefined) throw new Error(`no row ${id}`);
      return rowStatus(found, now).word;
    };
    expect(word("later")).toBe("Back today at 18:00");
    expect(word("tomorrow")).toBe("Back tomorrow at 09:00");
    expect(word("done")).toBe("Completed");
  });
});

describe("asks for shared control", () => {
  it("puts the owner's session under Waiting on you while someone asks, and names them", () => {
    const rows = inboxRows({
      rows: [
        row("asked", "running", { asks: ["grace"] }),
        row("ended", "completed", { asks: ["grace"], change: { id: "c-ended", files: 0 } }),
        row("quiet", "running"),
      ],
      marks: [],
      now,
      nameOf: (userId) => (userId === "grace" ? "Grace Hopper" : null),
    });
    const asked = rows.find((each) => each.session.id === "asked");
    expect(asked?.group).toBe("waiting");
    expect(asked === undefined ? null : rowStatus(asked, now).word).toBe(
      "Grace asked for shared control",
    );
    expect(rows.find((each) => each.session.id === "ended")?.group).toBe("done");
    expect(rows.find((each) => each.session.id === "quiet")?.group).toBe("running");
  });

  it("says what the agent asks first when the agent waits too", () => {
    const [waiting] = inboxRows({
      rows: [row("both", "waiting", { asks: ["grace"] })],
      marks: [],
      now,
    });
    expect(waiting === undefined ? null : rowStatus(waiting, now).word).not.toContain(
      "shared control",
    );
  });
});

describe("the two filters", () => {
  const rows = inboxRows({
    rows: [
      row("mine-web", "running"),
      row("theirs-web", "running", { owner: "grace" }),
      row("mine-infra", "running", { project: "infra" }),
    ],
    marks: [],
    now,
  });
  const ids = (filters: Parameters<typeof matchesFilters>[1]) =>
    rows
      .filter((each) => matchesFilters(each, filters, "ada"))
      .map((each) => each.session.id)
      .toSorted();

  it("show only the person's own sessions in every project by default", () => {
    expect(ids(DEFAULT_INBOX_FILTERS)).toEqual(["mine-infra", "mine-web"]);
  });

  it("show everyone's in one project", () => {
    expect(ids({ projectId: "web", mine: false })).toEqual(["mine-web", "theirs-web"]);
  });

  it("count what they let through in each group", () => {
    const groups = groupRows(
      rows.filter((each) => matchesFilters(each, DEFAULT_INBOX_FILTERS, "ada")),
    );
    expect(groups.running).toHaveLength(2);
    expect(groups.waiting).toHaveLength(0);
  });
});

describe("a row's words", () => {
  it("says why a waiting session waits, naming what the agent named on a phone", () => {
    const [waiting] = inboxRows({
      rows: [row("asks", "waiting", { ask: { kind: "command", subject: "terraform apply" } })],
      marks: [],
      now,
    });
    if (waiting === undefined) throw new Error("no row");
    expect(rowStatus(waiting, now).word).toBe("Wants to run a command");
    expect(askDetail(waiting.ask)).toBe("Wants to run terraform apply");
    expect(askDetail({ kind: "question", subject: "Back off on a 409?" })).toBe(
      "Asked: Back off on a 409?",
    );
    expect(askDetail({ kind: "edit", subject: null })).toBe("Wants to edit a file");
  });

  it("says what a running agent is doing, naming what it named on a phone", () => {
    const [running] = inboxRows({
      rows: [row("works", "running", { activity: { kind: "command", subject: "pnpm test" } })],
      marks: [],
      now,
    });
    if (running === undefined) throw new Error("no row");
    expect(rowStatus(running, now).word).toBe("Running a command");
    expect(activityDetail({ kind: "command", subject: "pnpm test" })).toBe("Running pnpm test");
    expect(activityDetail({ kind: "edit", subject: null })).toBe("Editing files");
  });

  it("calls an imported session waiting for its first message that, whatever its status", () => {
    const [imported] = inboxRows({
      rows: [row("imported", "running", { imported: true })],
      marks: [],
      now,
    });
    if (imported === undefined) throw new Error("no row");
    expect(rowStatus(imported, now).word).toBe("Waiting for your first message");
  });

  it("lets an ended handed-off session be marked done and brought back, while keeping live ones in Waiting on you", () => {
    const endedHandoff = row("ended-handoff", "stopped", {
      imported: true,
      lastNewAt: minutesAgo(30),
    });
    const liveHandoff = row("live-handoff", "starting", {
      imported: true,
      lastNewAt: minutesAgo(30),
    });

    const unmarked = inboxRows({ rows: [endedHandoff, liveHandoff], marks: [], now });
    expect(unmarked.map((each) => [each.session.id, each.group])).toEqual([
      ["ended-handoff", "waiting"],
      ["live-handoff", "waiting"],
    ]);

    const failedHandoff = row("failed-handoff", "failed", {
      imported: true,
      lastNewAt: minutesAgo(10),
    });
    const settled = inboxRows({
      rows: [endedHandoff, failedHandoff, liveHandoff],
      marks: [
        {
          sessionId: "ended-handoff",
          state: "settled",
          snoozedUntil: null,
          markedAt: minutesAgo(2),
        },
        {
          sessionId: "failed-handoff",
          state: "settled",
          snoozedUntil: null,
          markedAt: minutesAgo(2),
        },
        {
          sessionId: "live-handoff",
          state: "settled",
          snoozedUntil: null,
          markedAt: minutesAgo(2),
        },
      ],
      now,
    });
    const byId = new Map<string, (typeof settled)[number]>(
      settled.map((each) => [each.session.id, each]),
    );
    expect(byId.get("ended-handoff")?.group).toBe("done");
    expect(byId.get("ended-handoff")?.markedDone).toBe(true);
    expect(byId.get("failed-handoff")?.group).toBe("done");
    expect(byId.get("failed-handoff")?.markedDone).toBe(true);
    expect(byId.get("live-handoff")?.group).toBe("waiting");

    // Mark not done puts the ended handoff back in Waiting on you.
    const [reopened] = inboxRows({
      rows: [endedHandoff],
      marks: [
        { sessionId: "ended-handoff", state: "inbox", snoozedUntil: null, markedAt: minutesAgo(1) },
      ],
      now,
    });
    expect(reopened?.group).toBe("waiting");

    // A newer event invalidates an older Done mark on an ended handoff.
    const [newer] = inboxRows({
      rows: [{ ...endedHandoff, lastNewAt: minutesAgo(1) }],
      marks: [
        {
          sessionId: "ended-handoff",
          state: "settled",
          snoozedUntil: null,
          markedAt: minutesAgo(5),
        },
      ],
      now,
    });
    expect(newer?.group).toBe("waiting");
  });

  it("says how long ago in the row's short form", () => {
    expect(age(new Date(now.getTime() - 59_000), now)).toBe("now");
    expect(age(minutesAgo(4), now)).toBe("4m");
    expect(age(minutesAgo(60), now)).toBe("1h");
    expect(age(minutesAgo(DAYS * 3 + 5), now)).toBe("3d");
  });

  it("counts the live sessions sharing a workspace, not the ones that ended there", () => {
    const rows = inboxRows({
      rows: [
        row("a", "running", { worktree: "shared" }),
        row("b", "waiting", { worktree: "shared" }),
        row("c", "completed", { worktree: "shared" }),
        row("alone", "running"),
      ],
      marks: [],
      now,
    });
    const shared = Object.fromEntries(
      rows.map((each) => [each.session.id, sharedWith(each, rows)]),
    );
    expect(shared).toEqual({ a: 2, b: 2, c: null, alone: null });
  });
});

describe("what this browser keeps", () => {
  it("reads back the filters it kept, and the default for anything else", () => {
    expect(parseInboxFilters({ projectId: "web", mine: false })).toEqual({
      projectId: "web",
      mine: false,
    });
    expect(parseInboxFilters({ projectId: 3 })).toEqual(DEFAULT_INBOX_FILTERS);
    expect(parseInboxFilters("garbage")).toEqual(DEFAULT_INBOX_FILTERS);
  });

  it("keeps each group's fold, and the default for a group it never folded", () => {
    expect(parseInboxFolds({ running: true, waiting: false, review: "yes" })).toEqual({
      waiting: false,
      review: true,
      running: true,
      snoozed: false,
      done: false,
    });
  });
});

const ids = (rows: ReadonlyArray<{ readonly session: { readonly id: string } }>) =>
  rows.map((each) => each.session.id);

describe("the collapsed sidebar", () => {
  const grouped = (rows: ReadonlyArray<SessionInboxRowDto>) =>
    groupRows(inboxRows({ rows, marks: [], now }));

  it("shows the sessions of the open groups, Waiting on you first, and none from a folded group", () => {
    const groups = grouped([
      row("works", "running"),
      row("ended", "completed", { change: { id: "c-ended", files: 2 } }),
      row("asks", "waiting"),
    ]);
    expect(ids(railRows(groups, DEFAULT_INBOX_FOLDS, undefined))).toEqual(["asks", "ended"]);
    expect(
      ids(railRows(groups, { ...DEFAULT_INBOX_FOLDS, running: true, review: false }, undefined)),
    ).toEqual(["asks", "works"]);
  });

  it("lists a group's first five, as the full sidebar does, and the open session past them", () => {
    const waiting = Array.from({ length: 7 }, (_, index) =>
      row(`w${index}`, "waiting", { updated: minutesAgo(index + 1) }),
    );
    const groups = grouped(waiting);
    expect(ids(railRows(groups, DEFAULT_INBOX_FOLDS, undefined))).toEqual([
      "w0",
      "w1",
      "w2",
      "w3",
      "w4",
    ]);
    expect(ids(railRows(groups, DEFAULT_INBOX_FOLDS, "w6"))).toEqual([
      "w0",
      "w1",
      "w2",
      "w3",
      "w4",
      "w6",
    ]);
  });

  it("opens in full unless this browser folded it", () => {
    expect(parseSidebarExpanded(false)).toBe(false);
    expect(parseSidebarExpanded(true)).toBe(true);
    expect(parseSidebarExpanded("false")).toBe(true);
    expect(parseSidebarExpanded(undefined)).toBe(true);
  });
});

describe("collapseMapChanges", () => {
  it("collapses multiple sessions of a feature-map Change into one row using highest-priority group", () => {
    const rows = inboxRows({
      rows: [
        row("s-running", "running", { worktree: "wt-c15", updated: minutesAgo(1) }),
        row("s-waiting", "waiting", { worktree: "wt-c15", updated: minutesAgo(5) }),
        row("s-standalone", "running", { worktree: "wt-other", updated: minutesAgo(2) }),
      ],
      marks: [],
      now,
    });
    const collapsed = collapseMapChanges(rows, [
      {
        projectId: ProjectId.make("web"),
        projectName: "web",
        featureCount: 3,
        openBugs: 0,
        generating: false,
        changes: [
          {
            id: "change-15",
            shortId: "C15",
            title: "Fix CSV date filtering",
            featureId: "feat-1",
            featureName: "Campaign export",
            worktree: "wt-c15",
            sessionIds: ["s-running", "s-waiting"],
            running: true,
            checkVerdict: null,
            updatedAt: now.getTime(),
          },
        ],
      },
    ]);
    expect(collapsed).toHaveLength(2);
    const changeRow = collapsed.find((r) => r.mapChange?.id === "change-15");
    expect(changeRow?.session.id).toBe("s-waiting");
    expect(changeRow?.group).toBe("waiting");
    expect(changeRow?.mapChange).toMatchObject({
      shortId: "C15",
      title: "Fix CSV date filtering",
      featureId: "feat-1",
    });
    const standalone = collapsed.find((r) => r.session.id === "s-standalone");
    expect(standalone?.mapChange).toBeUndefined();
  });

  it("also matches Change sessions by worktree when a session was added after the last attempt", () => {
    const rows = inboxRows({
      rows: [
        row("s-extra", "completed", {
          worktree: "wt-c18",
          change: { id: "c-extra", files: 3 },
          updated: minutesAgo(4),
        }),
      ],
      marks: [],
      now,
    });
    const collapsed = collapseMapChanges(rows, [
      {
        projectId: ProjectId.make("web"),
        projectName: "web",
        featureCount: 1,
        openBugs: 0,
        generating: false,
        changes: [
          {
            id: "change-18",
            shortId: "C18",
            title: "Collect Google Ads metrics",
            featureId: null,
            featureName: null,
            worktree: "wt-c18",
            sessionIds: [],
            running: false,
            checkVerdict: null,
            updatedAt: now.getTime(),
          },
        ],
      },
    ]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.mapChange?.shortId).toBe("C18");
    expect(collapsed[0]?.group).toBe("review");
  });
});

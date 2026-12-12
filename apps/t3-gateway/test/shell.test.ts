import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ShellStreamItem,
  type ServerProvider,
} from "@mend/t3-contracts";
import { assert, describe, it, TestClock } from "@mend/test-ci/effect-vitest";
import * as Effect from "effect/Effect";

import { refreshKeyOf } from "../src/hub.ts";
import { NO_LIFECYCLE } from "../src/lifecycle.ts";
import { startFakeMend, type FakeMend } from "./support/fake-mend.ts";
import { feed } from "./support/feed.ts";
import { gatewayTestLayer } from "./support/gateway.ts";
import { pairAndConnect } from "./support/rpc.ts";
import { GatewayTimers, withGatewayTimers } from "./support/timers.ts";

/**
 * Phase 1's shell (ADR 0012, "The surface"): Mend's projects and protocol sessions, kept live from
 * the person's SSE stream. A session started anywhere in Mend (its web app, the CLI, Slack)
 * appears without the client asking again.
 */

const withGateway = <A, E, R>(
  test: (mend: FakeMend) => Effect.Effect<A, E, R>,
  options: Parameters<typeof gatewayTestLayer>[2] = {},
) =>
  Effect.gen(function* () {
    const mend = yield* startFakeMend;
    return yield* test(mend).pipe(
      Effect.scoped,
      Effect.provide(gatewayTestLayer(mend.url, ":memory:", options)),
    );
  });

type Item = OrchestrationV2ShellStreamItem;
const isKind =
  <K extends Item["kind"]>(kind: K) =>
  (item: Item): item is Extract<Item, { kind: K }> =>
    item.kind === kind;

const claudeModels = (providers: ReadonlyArray<ServerProvider>) =>
  providers.find((provider) => provider.instanceId === "claudeAgent")?.models ?? [];

const legacyCodexModels = (providers: ReadonlyArray<ServerProvider>) =>
  providers.find((p) => p.instanceId === "codex")?.models.filter((model) => model.isLegacy);

describe("the shell", () => {
  // A paired client falls back to another model on send if the saved ID is missing in its picker.
  it.live("keeps a visible import's model in the picker until the last such thread leaves", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        const choice = { harness: "claude", model: "claude-opus-5-5" };
        workbench.addProject("shop", "shop");
        workbench.addWaitingImport("shop", "order", choice);
        workbench.addWaitingImport("shop", "receipt", choice);
        workbench.addWaitingImport("shop", "catalog", { harness: "claude", model: "opus" });
        const { rpc } = yield* pairAndConnect(mend, "SAVED-CHOICE");
        const config = yield* feed(rpc[WS_METHODS.subscribeServerConfig]({}));
        yield* config.next((event) => event.type === "snapshot");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        yield* shell.next(isKind("snapshot"));
        const updates = config.next((event) => event.type === "providerStatuses");
        const options = claudeModels((yield* rpc[WS_METHODS.serverGetConfig]({})).providers);
        assert.deepStrictEqual(
          options.map((model) => model.slug),
          ["mend:claude-default", "fable", "opus", choice.model],
        );
        assert.deepStrictEqual(claudeModels((yield* updates).payload.providers), options);
        const saved = options.at(-1);
        assert.strictEqual(saved?.name, "Claude Opus 5.5");
        assert.strictEqual(saved?.isLegacy, true);
        assert.strictEqual(saved?.isCustom, false);
        assert.strictEqual(saved?.capabilities?.optionDescriptors?.[0]?.id, "effort");
        assert.deepStrictEqual(
          options.filter((model) => model.isDefault).map((model) => model.slug),
          ["mend:claude-default"],
        );
        workbench.removeSession("order");
        yield* shell.next(isKind("thread.removed"));
        workbench.removeSession("receipt");
        yield* shell.next(isKind("thread.removed"));
        assert.deepStrictEqual(
          claudeModels((yield* updates).payload.providers),
          options.slice(0, -1),
        );
        assert.strictEqual(mend.modelReads.length, 2);
        assert.isFalse(workbench.calls.some((call) => call.path.endsWith("/turns")));
      }),
    ),
  );

  it.live("adds only the paired person's visible Codex choices and drops them on access loss", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("shop", "shop");
        workbench.projectVisibility.set("shop", "private");
        workbench.addWaitingImport("shop", "order", { harness: "codex", model: "gpt-6.3-astra" });
        const owner = yield* pairAndConnect(mend, "OWNER");
        const guest = yield* pairAndConnect(mend, "GUEST", {
          id: "user-2",
          name: "Bob",
          email: "bob@example.com",
        });
        for (const { rpc } of [owner, guest]) {
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          yield* shell.next(isKind("snapshot"));
        }
        const owned = legacyCodexModels(
          (yield* owner.rpc[WS_METHODS.serverGetConfig]({})).providers,
        );
        assert.deepStrictEqual(
          owned?.map((model) => model.slug),
          ["gpt-6.3-astra"],
        );
        assert.deepStrictEqual(
          owned?.[0]?.capabilities?.optionDescriptors?.map((option) => option.id),
          ["reasoningEffort", "serviceTier"],
        );
        const config = yield* feed(guest.rpc[WS_METHODS.subscribeServerConfig]({}));
        assert.deepStrictEqual(
          legacyCodexModels(
            (yield* config.next((event) => event.type === "snapshot")).config.providers,
          ),
          [],
        );
        const access = () => workbench.emit({ type: "user", userId: "user-2", facet: "access" });
        const updates = config.next((event) => event.type === "providerStatuses");
        workbench.projectVisibility.set("shop", "shared");
        access();
        assert.deepStrictEqual(legacyCodexModels((yield* updates).payload.providers), owned);
        workbench.projectVisibility.set("shop", "private");
        access();
        assert.deepStrictEqual(legacyCodexModels((yield* updates).payload.providers), []);
        assert.deepStrictEqual(
          legacyCodexModels((yield* owner.rpc[WS_METHODS.serverGetConfig]({})).providers),
          owned,
        );
      }),
    ),
  );

  it.live("shows imported pins and snoozes without putting an archive back in the inbox", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("shop", "shop");
        const at = "2026-01-01T00:00:00.000Z";
        for (const [id, marks] of [
          ["pinned", { pinnedAt: at, pinOrderKey: "a0" }],
          ["snoozed", { snoozedAt: at, snoozedUntil: "2099-01-01T00:00:00.000Z" }],
          ["archived", { archivedAt: at }],
        ] as const) {
          workbench.addWaitingImport("shop", id);
          workbench.importedThreadStates.set(id, { ...NO_LIFECYCLE, archivedAt: null, ...marks });
        }
        const { rpc } = yield* pairAndConnect(mend, "MARKS");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        const { snapshot } = yield* shell.next(isKind("snapshot"));
        assert.deepStrictEqual(snapshot.threads.map((t) => t.id).toSorted(), ["pinned", "snoozed"]);
        assert.strictEqual(snapshot.threads.find((t) => t.id === "pinned")?.pinOrderKey, "a0");
        assert.isNotNull(snapshot.threads.find((t) => t.id === "snoozed")?.snoozedUntil);
      }),
    ),
  );

  it.live("opens a cold sidebar and reads only the selected import, once", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("shop", "shop");
        const last = workbench.addWaitingImport("shop", "order");
        workbench.addWaitingImport("shop", "unopened");
        const { rpc, access, client } = yield* pairAndConnect(mend, "COLD");
        const headers = {
          authorization: `Bearer ${access.access_token}`,
          [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        } as const;
        const first = yield* client.orchestration.shellSnapshot({ headers });
        const row = first.threads.find((thread) => thread.id === "order");
        assert.strictEqual(first.threads.length, 2);
        assert.strictEqual(row?.status, "completed");
        assert.strictEqual(row?.runtimeMode, "approval-required");
        assert.strictEqual(row?.latestRunId, last.id);
        assert.strictEqual(row?.itemCount, 2);
        assert.strictEqual(row?.visibleItemCount, 2);
        const reads = (id: string) =>
          workbench.calls.filter((call) => call.path.startsWith(`/api/sessions/${id}/`));
        assert.deepStrictEqual(
          reads("order").map((call) => call.path),
          [],
        );
        const threadId = ThreadId.make("order");
        const [opened, live] = yield* Effect.all(
          [
            client.orchestration.threadBoundedSnapshot({
              headers,
              params: { threadId },
              query: {},
            }),
            feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId })),
          ],
          { concurrency: 2 },
        );
        const snapshot = yield* live.next((item) => item.kind === "snapshot");
        assert.strictEqual(opened.projection.runs.length, 2);
        assert.strictEqual(snapshot.projection.runs.length, 2);
        const second = yield* client.orchestration.shellSnapshot({ headers });
        assert.deepStrictEqual(
          second.threads.find((thread) => thread.id === "order"),
          row,
        );
        assert.strictEqual(
          workbench.calls.filter((call) => call.path === "/api/projects").length,
          1,
        );
        assert.strictEqual(reads("order").filter((call) => call.path.endsWith("/turns")).length, 1);
        assert.deepStrictEqual(
          reads("unopened").map((call) => call.path),
          [],
        );
      }),
    ),
  );

  it.live("catches up if the first event subscription opens after the sidebar", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        const stream = Promise.withResolvers<void>();
        workbench.holds.push({
          method: "GET",
          path: /^\/api\/events$/,
          before: true,
          reached: () => {},
          until: stream.promise,
        });
        workbench.addProject("shop", "shop");
        const { rpc } = yield* pairAndConnect(mend, "LATE");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        try {
          yield* shell.next(isKind("snapshot"));
          workbench.addWaitingImport("shop", "during-gap");
        } finally {
          stream.resolve();
        }
        const added = yield* shell.next(isKind("thread.updated"));
        assert.strictEqual(added.thread.id, "during-gap");
        assert.strictEqual(added.thread.status, "completed");
      }),
    ),
  );

  it.live(
    "shows imported threads with their original model and permission mode before any agent runs",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          const { workbench } = mend;
          workbench.addProject("shop", "shop");
          const session = workbench.addSession({
            id: "imported",
            projectId: "shop",
            harness: "antigravity",
          });
          workbench.agents.delete(session.id);
          Object.assign(session, {
            importedConversationWaiting: true,
            importedPermissionMode: "ask",
            status: "starting",
            model: "gemini-4-neon",
            effort: "high",
          });
          workbench.addTurn(session.id, "Fix the total", "completed");
          workbench.addSession({ id: "empty", projectId: "shop" });
          workbench.agents.delete("empty");
          const { rpc } = yield* pairAndConnect(mend, "IMPORT");
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          const { snapshot } = yield* shell.next(isKind("snapshot"));
          assert.deepStrictEqual(
            snapshot.threads.map((thread) => thread.id),
            ["imported"],
          );
          const [thread] = snapshot.threads;
          assert.strictEqual(thread?.title, "Fix the total");
          assert.strictEqual(thread?.providerInstanceId, "antigravity");
          assert.strictEqual(thread?.runtimeMode, "approval-required");
          assert.strictEqual(thread?.modelSelection.model, "gemini-4-neon");
          assert.strictEqual(thread?.status, "completed");
        }),
      ),
  );

  it.live("keeps a session visible while its transcript state is unknown", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        mend.workbench.addSession({
          id: "session-starting",
          projectId: "project-1",
          hasTranscript: null,
        });
        const { rpc } = yield* pairAndConnect(mend, "UNKNOWN-TRANSCRIPT");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        const { snapshot } = yield* shell.next(isKind("snapshot"));
        assert.strictEqual(
          snapshot.projects[0]?.repositoryIdentity?.canonicalKey,
          "github.com/sealant-sh/mend",
        );
        assert.deepStrictEqual(
          snapshot.threads.map((thread) => thread.id),
          ["session-starting"],
        );
      }),
    ),
  );

  it.live("projects Mend's projects and protocol sessions, and follows Mend live", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("project-1", "mend");
        workbench.addSession({ id: "session-codex", projectId: "project-1", label: "fix login" });
        workbench.addSession({
          id: "session-claude",
          projectId: "project-1",
          harness: "claude",
          permissionMode: "ask",
        });
        // A terminal session and a shell are not threads.
        workbench.addSession({ id: "session-pty", projectId: "project-1", kind: "agent-pty" });
        workbench.addSession({
          id: "session-opencode",
          projectId: "project-1",
          harness: "opencode",
        });
        const first = workbench.addTurn(
          "session-claude",
          "Read the README\nand summarise it",
          "completed",
        );

        const { rpc, access, client } = yield* pairAndConnect(mend, "SHELL");
        const shell = yield* feed(
          rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({ requestCompletionMarker: true }),
        );

        const { snapshot } = yield* shell.next(isKind("snapshot"));
        assert.deepStrictEqual(
          snapshot.projects.map((project) => [project.id, project.title, project.workspaceRoot]),
          [["project-1", "mend", "/var/lib/mend/store/project-1/repo.git"]],
        );
        // A new thread starts in a new worktree: every Mend session has one (`launch.ts`).
        assert.strictEqual(snapshot.projects[0]?.defaultThreadEnvMode, "worktree");
        // t3code's onboarding asks what it could import; Mend's projects are here already.
        const scan = yield* rpc[WS_METHODS.agentSessionsScan]({});
        assert.deepStrictEqual(scan.candidates, []);
        assert.deepStrictEqual(snapshot.threads.map((thread) => thread.id).toSorted(), [
          "session-claude",
          "session-codex",
        ]);
        const claude = snapshot.threads.find((thread) => thread.id === "session-claude");
        assert.strictEqual(claude?.providerInstanceId, "claudeAgent");
        assert.strictEqual(claude?.runtimeMode, "approval-required");
        // No label: the first line of the first message names it.
        assert.strictEqual(claude?.title, "Read the README");
        assert.strictEqual(claude?.status, "completed");
        assert.strictEqual(claude?.latestRunId, first.id);
        assert.strictEqual(
          claude?.worktreePath,
          "/var/lib/mend/store/project-1/worktrees/wt-session-claude",
        );
        const codex = snapshot.threads.find((thread) => thread.id === "session-codex");
        assert.strictEqual(codex?.title, "fix login");
        assert.strictEqual(codex?.runtimeMode, "full-access");
        assert.strictEqual(codex?.status, "idle");
        assert.strictEqual(codex?.modelSelection.model, "gpt-6.1-sol");
        yield* shell.next(isKind("synchronized"));

        // Read as the person who paired, over one event stream.
        const token = `Bearer ${mend.claims[0]?.token}`;
        assert.isTrue(workbench.calls.every((call) => call.authorization === token));
        assert.strictEqual(workbench.eventStreams, 1);

        // A session started from Mend's web app appears.
        workbench.addSession({ id: "session-web", projectId: "project-1", label: "from the web" });
        const added = yield* shell.next(
          (item): item is Extract<Item, { kind: "thread.updated" }> =>
            item.kind === "thread.updated" && item.thread.id === "session-web",
        );
        assert.isAbove(added.sequence, snapshot.snapshotSequence);
        assert.strictEqual(added.thread.title, "from the web");

        // A turn starts on it: the thread runs.
        const turn = workbench.addTurn("session-web", "Add a test");
        const running = yield* shell.next(
          (item): item is Extract<Item, { kind: "thread.updated" }> =>
            item.kind === "thread.updated" &&
            item.thread.id === "session-web" &&
            item.thread.status === "running",
        );
        assert.strictEqual(running.thread.activeRunId, turn.id);
        assert.isAbove(running.sequence, added.sequence);

        // The agent asks: the thread waits on the person, and says what for.
        const request = workbench.addRequest(turn, {
          kind: "command-approval",
          title: "rm -rf dist",
        });
        const waiting = yield* shell.next(
          (item): item is Extract<Item, { kind: "thread.updated" }> =>
            item.kind === "thread.updated" &&
            item.thread.id === "session-web" &&
            item.thread.status === "waiting",
        );
        assert.strictEqual(waiting.thread.pendingRuntimeRequest?.id, request.id);
        assert.strictEqual(waiting.thread.pendingRuntimeRequest?.kind, "command");

        // The same shell over HTTP.
        const viaHttp = yield* client.orchestration.shellSnapshot({
          headers: {
            authorization: `Bearer ${access.access_token}`,
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          },
        });
        assert.strictEqual(viaHttp.snapshotSequence, waiting.sequence);
        assert.strictEqual(
          viaHttp.threads.find((thread) => thread.id === "session-web")?.status,
          "waiting",
        );

        // A session removed in Mend leaves the shell.
        workbench.removeSession("session-web");
        const removed = yield* shell.next(isKind("thread.removed"));
        assert.strictEqual(removed.threadId, "session-web");
      }),
    ),
  );

  it.live(
    "reads everything once when it opens, though Mend says its first stream is subscribed",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          const { workbench } = mend;
          workbench.addProject("project-1", "mend");
          const { rpc } = yield* pairAndConnect(mend, "OPENED");
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          yield* shell.next(isKind("snapshot"));
          yield* Effect.promise(() => workbench.waitForEventStream());
          // Time for an `opened` that started a second full read to make it.
          yield* Effect.sleep("300 millis");
          const projectReads = workbench.calls.filter(
            (call) => call.method === "GET" && call.path === "/api/projects",
          );
          assert.strictEqual(projectReads.length, 1);
        }),
      ),
  );

  it.effect("reads everything again after Mend's stream drops", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const timers = yield* GatewayTimers;
        const { workbench } = mend;
        workbench.addProject("project-1", "mend");
        const { rpc } = yield* pairAndConnect(mend, "RECONNECT");
        const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        yield* TestClock.withLive(shell.next(isKind("snapshot")));

        // Mend restarts; a session is started while the gateway is not listening, and Mend's
        // reads fail for a while after its event stream is back.
        workbench.projectsDown = true;
        const opened = workbench.eventStreamsOpened;
        workbench.dropStreams();
        workbench.addSession({ id: "session-missed", projectId: "project-1" });
        yield* timers.drive(
          { within: "1 second", deadline: "1 second" },
          () => workbench.eventStreamsOpened > opened,
          "the reconnect to Mend's event stream",
        );
        yield* timers.parked("3 seconds", "the full read's retry after Mend failed it");
        workbench.projectsDown = false;
        yield* timers.runOut("3 seconds", "the full read's retry after Mend failed it");
        const caught = yield* TestClock.withLive(
          shell.next(
            (item): item is Extract<Item, { kind: "thread.updated" }> =>
              item.kind === "thread.updated" && item.thread.id === "session-missed",
            "10 seconds",
          ),
        );
        assert.strictEqual(caught.thread.status, "idle");
      }),
    ).pipe(withGatewayTimers),
  );
});

describe("devices and late pointers", () => {
  it.live(
    "a device revoked in Mend loses its socket while the person's other device keeps reading",
    () =>
      withGateway((mend) =>
        Effect.gen(function* () {
          const { workbench } = mend;
          workbench.addProject("project-1", "mend");
          const laptop = yield* pairAndConnect(mend, "LAPTOP");
          const tablet = yield* pairAndConnect(mend, "TABLET");
          const laptopShell = yield* feed(
            laptop.rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}),
          );
          yield* laptopShell.next(isKind("snapshot"));
          const tabletShell = yield* feed(
            tablet.rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}),
          );
          yield* tabletShell.next(isKind("snapshot"));

          // The tablet is revoked in Mend; Mend tells the person's stream their devices moved.
          mend.revoke(mend.claims[1]?.token ?? "");
          workbench.emit({ type: "user", userId: "user-1", facet: "devices" });

          // Its socket closes: nothing more answers on it.
          // Real time: polls until the real socket closes
          yield* Effect.gen(function* () {
            for (;;) {
              const probe = yield* Effect.exit(
                tablet.rpc[WS_METHODS.serverProbe]({}).pipe(Effect.timeout("1 second")),
              );
              if (probe._tag === "Failure") return;
              yield* Effect.sleep("100 millis");
            }
          }).pipe(Effect.timeout("5 seconds"));
          // Its bearer no longer authenticates over HTTP either.
          const viaHttp = yield* Effect.exit(
            tablet.client.orchestration.shellSnapshot({
              headers: {
                authorization: `Bearer ${tablet.access.access_token}`,
                [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
              },
            }),
          );
          assert.isTrue(viaHttp._tag === "Failure");

          // The laptop still follows Mend.
          workbench.addSession({ id: "session-after", projectId: "project-1" });
          yield* laptopShell.next(
            (item): item is Extract<Item, { kind: "thread.updated" }> =>
              item.kind === "thread.updated" && item.thread.id === "session-after",
          );
          assert.deepStrictEqual(yield* laptop.rpc[WS_METHODS.serverProbe]({}), {});
        }),
      ),
  );

  it.live("a device the session check finds revoked loses its socket too", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        mend.workbench.addProject("project-1", "mend");
        const { rpc, client, access } = yield* pairAndConnect(mend, "SESSIONCHECK");
        assert.deepStrictEqual(yield* rpc[WS_METHODS.serverProbe]({}), {});
        // Revoked in Mend with no pointer: the client's own session check finds it.
        mend.revoke(mend.claims[0]?.token ?? "");
        const state = yield* client.auth.session({
          headers: { authorization: `Bearer ${access.access_token}` },
        });
        assert.isFalse(state.authenticated);
        // Real time: polls until the real socket closes
        yield* Effect.gen(function* () {
          for (;;) {
            const probe = yield* Effect.exit(
              rpc[WS_METHODS.serverProbe]({}).pipe(Effect.timeout("1 second")),
            );
            if (probe._tag === "Failure") return;
            yield* Effect.sleep("100 millis");
          }
        }).pipe(Effect.timeout("3 seconds"));
      }),
    ),
  );

  it.live("revoking a person's last device stops the hub reading Mend for them", () =>
    withGateway((mend) =>
      Effect.gen(function* () {
        const { workbench } = mend;
        workbench.addProject("project-1", "mend");
        const only = yield* pairAndConnect(mend, "ONLYDEVICE");
        const shell = yield* feed(only.rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
        yield* shell.next(isKind("snapshot"));
        assert.strictEqual(workbench.eventStreams, 1);

        // Mend keeps the event stream open on a revocation (it closes it only when the account
        // goes); the gateway closes it itself.
        mend.revoke(mend.claims[0]?.token ?? "");
        workbench.emit({ type: "user", userId: "user-1", facet: "devices" });
        yield* Effect.gen(function* () {
          while (workbench.eventStreams > 0) yield* Effect.sleep("100 millis");
        }).pipe(Effect.timeout("5 seconds"));
        const reads = workbench.calls.length;
        // Real time: rules out reads after the hub closed its stream; no gateway timer is left
        yield* Effect.sleep("1500 millis");
        assert.strictEqual(workbench.eventStreams, 0);
        assert.strictEqual(workbench.calls.length, reads);
      }),
    ),
  );

  it.live("a pointer that arrives during the first full read is applied after it", () => {
    const pointerConsumed = Promise.withResolvers<void>();
    const deviceChecked = Promise.withResolvers<void>();
    let awaitingDeviceCheck = false;
    return withGateway(
      (mend) =>
        Effect.gen(function* () {
          const { workbench } = mend;
          workbench.addProject("project-1", "mend");
          workbench.addSession({ id: "session-1", projectId: "project-1" });
          const turn = workbench.addTurn("session-1", "A turn that ends during the read");
          const { rpc } = yield* pairAndConnect(mend, "LATEPOINTER");
          // Hold the request read until the concurrent turn read captured its running state.
          const reading = workbench.holdNextRequestsRead("session-1");
          yield* Effect.addFinalizer(() => Effect.sync(reading.release));
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          yield* Effect.promise(() => Promise.all([reading.entered, reading.turnsRead]));
          yield* Effect.promise(() => workbench.waitForEventStream());
          workbench.setTurn(turn, "completed");
          yield* Effect.promise(() => pointerConsumed.promise);
          // The worker handles device checks while the full read is held. This following key
          // proves it handled the conversation pointer before the request answer is released.
          awaitingDeviceCheck = true;
          workbench.emit({ type: "user", userId: "user-1", facet: "devices" });
          yield* Effect.promise(() => deviceChecked.promise);
          reading.release();
          const { snapshot } = yield* shell.next(isKind("snapshot"));
          assert.strictEqual(snapshot.threads[0]?.status, "running");
          const caught = yield* shell.next(
            (item): item is Extract<Item, { kind: "thread.updated" }> =>
              item.kind === "thread.updated" && item.thread.status === "completed",
          );
          assert.strictEqual(caught.thread.id, "session-1");
        }),
      {
        eventConsumed: (pointer) =>
          Effect.sync(() => {
            if (pointer.type === "agent-conversation" && pointer.sessionId === "session-1") {
              pointerConsumed.resolve();
            }
          }),
        deviceCheckObserver: () =>
          awaitingDeviceCheck ? Effect.sync(() => deviceChecked.resolve()) : Effect.void,
      },
    );
  });
});

describe("Mend's pointers", () => {
  it("refreshes what each pointer names, and nothing for record lines", () => {
    assert.strictEqual(
      refreshKeyOf({ type: "session", sessionId: "s", projectId: "p" }),
      "project:p",
    );
    assert.strictEqual(
      refreshKeyOf({ type: "agent-conversation", sessionId: "s", projectId: "p" }),
      "conversation:s",
    );
    assert.strictEqual(refreshKeyOf({ type: "resync" }), "all");
    assert.strictEqual(refreshKeyOf({ type: "user", facet: "devices" }), "devices");
    assert.strictEqual(refreshKeyOf({ type: "user", facet: "access" }), "all");
    assert.isNull(refreshKeyOf({ type: "user", facet: "git-access" }));
    assert.isNull(refreshKeyOf({ type: "session-progress", sessionId: "s", projectId: "p" }));
  });
});

describe("the hub's background fibers", () => {
  it.live("logs a pointer's handling that dies, and reads Mend's events again", () => {
    const logs: Array<string> = [];
    let dieOnNext = false;
    // Set by the hub's own event reading, which the loop below waits on.
    const seen = { afterDeath: false };
    const ignored = { type: "user", userId: "user-1", facet: "git-access" } as const;
    return withGateway(
      (mend) =>
        Effect.gen(function* () {
          const { workbench } = mend;
          workbench.addProject("project-1", "mend");
          const { rpc } = yield* pairAndConnect(mend, "DIESONCE");
          const shell = yield* feed(rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}));
          yield* shell.next(isKind("snapshot"));
          yield* Effect.promise(() => workbench.waitForEventStream());

          dieOnNext = true;
          workbench.emit(ignored);
          yield* Effect.gen(function* () {
            while (!logs.some((line) => line.includes("reading of Mend's event stream failed")))
              yield* Effect.sleep("50 millis");
          }).pipe(Effect.timeout("5 seconds"));
          assert.isTrue(logs.some((line) => line.includes("A pointer's handling died")));

          // The hub subscribes again after its backoff, and handles what Mend sends it.
          yield* Effect.gen(function* () {
            while (!seen.afterDeath) {
              workbench.emit(ignored);
              yield* Effect.sleep("100 millis");
            }
          }).pipe(Effect.timeout("5 seconds"));
        }),
      {
        logs,
        eventConsumed: (pointer) =>
          pointer.type === "user" && pointer.facet === "git-access"
            ? Effect.suspend(() => {
                if (!dieOnNext) {
                  seen.afterDeath = true;
                  return Effect.void;
                }
                dieOnNext = false;
                return Effect.die(new Error("A pointer's handling died"));
              })
            : Effect.void,
      },
    );
  });
});

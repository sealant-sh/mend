import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Redacted, Ref, Schema, Tracer } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { Registry, type RegistryRow } from "../src/registry.ts";
import { AcpLogin, AcpSettings, type MendLogin } from "../src/settings.ts";
import { type AcpStatusQuery, readAcpStatus } from "../src/status-command.ts";
import { StatusSource } from "../src/status-source.ts";
import { AcpStatus } from "../src/status.ts";

/** What the stubbed Mend answers a path with: a status and a JSON body, no answer, or never. */
type Answer = { readonly status: number; readonly body: unknown } | "unreachable" | "silent";

const SECRET = "secret-token-4f1c";
const SESSION = "11111111-2222-4333-8444-555555555555";
const OTHER_SESSION = "99999999-2222-4333-8444-555555555555";
const WORKTREE = "worktree-1";
const CHANGE = "change-1";
const AT = "2026-12-07T10:00:00.000Z";

/** What Mend counted at its last checkpoint: older than the stats read, so it may differ. */
const inboxFileCount = 3;

const inboxRow = (fields: { readonly annotation?: unknown } = {}) => ({
  session: {
    id: SESSION,
    projectId: "project-1",
    worktreeId: WORKTREE,
    harness: "codex",
    label: null,
    branch: "mend/fix-login",
    status: "waiting",
    ownerUserId: "user-1",
    sharedControlEnabledAt: null,
    sharedControlUserIds: [],
    startedAt: AT,
    settledAt: null,
    createdAt: AT,
    updatedAt: AT,
    importedConversationWaiting: false,
  },
  projectName: "app",
  title: "Fix the login redirect",
  annotation:
    "annotation" in fields
      ? fields.annotation
      : {
          changeId: CHANGE,
          totalComments: 3,
          pendingFollowUp: false,
          liveServices: 2,
          currentAgent: null,
          fileCount: inboxFileCount,
        },
  ask: { kind: "command", subject: "pnpm test" },
  activity: null,
  // `failure` and `turnOpen` are absent, as from a server before them.
});

const comment = (id: string, state: string) => ({
  id,
  changeId: CHANGE,
  file: "src/login.ts",
  line: 12,
  endLine: null,
  anchor: null,
  authorKind: "reviewer",
  authorName: "Ann",
  body: "Why here?",
  kind: "note",
  suggestion: null,
  state,
  evidence: [],
  sentToSessionId: null,
  createdAt: AT,
  updatedAt: AT,
});

const preview = (id: string, serviceName: string, open: string | null, status: Array<string>) => ({
  preview: {
    id,
    serviceName,
    label: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
    scope: "worktree",
    projectId: "project-1",
    worktreeId: WORKTREE,
    state: "kept",
  },
  binding: { _tag: "Unbound", reason: "no-live-attempt" },
  status,
  open,
});

const service = (input: {
  readonly id: string;
  readonly sessionId: string;
  readonly name: string;
  readonly attempt?: string;
  readonly forward?: string;
  readonly observation?: string;
  readonly browserUrls?: ReadonlyArray<string | null>;
  /** Where its endpoints listen: a private interface (the default) or the Mend host's loopback. */
  readonly scope?: "loopback" | "private";
}) => ({
  service: {
    id: input.id,
    sessionId: input.sessionId,
    name: input.name,
    declarationSource: "explicit-run",
    workspacePort: 5173,
    transport: "tcp",
    browserScheme: "http",
    bindAddresses: null,
    preferredHostPort: null,
    currentAttemptId: input.attempt === undefined ? null : `process-${input.id}`,
    currentForwardId: input.forward === undefined ? null : `forward-${input.id}`,
    attemptHistoryComplete: true,
    forwardHistoryComplete: true,
    observationHistoryComplete: true,
    createdAt: AT,
    updatedAt: AT,
  },
  attempts:
    input.attempt === undefined
      ? []
      : [
          {
            id: `process-${input.id}`,
            sessionId: input.sessionId,
            sealantWorkspaceId: "workspace-1",
            sealantSessionId: null,
            sealantRunId: null,
            launchCorrelationId: null,
            serviceId: input.id,
            attemptOrdinal: 1,
            kind: "service",
            harness: null,
            providerSessionId: null,
            protocolOptions: null,
            label: null,
            argv: ["pnpm", "dev"],
            status: input.attempt,
            exitCode: null,
            workspacePort: 5173,
            protocol: "tcp",
            hostPort: null,
            createdAt: AT,
            exitedAt: null,
            updatedAt: AT,
          },
        ],
  currentForward:
    input.forward === undefined
      ? null
      : {
          id: `forward-${input.id}`,
          serviceId: input.id,
          sealantWorkspaceId: "workspace-1",
          preferredHostPort: null,
          hostPort: 41000,
          boundAddresses: ["10.0.0.5"],
          state: input.forward,
          error: null,
          supersedesForwardId: null,
          createdAt: AT,
          boundAt: AT,
          closedAt: null,
          updatedAt: AT,
        },
  previousForward: null,
  latestObservation:
    input.observation === undefined
      ? null
      : {
          id: `observation-${input.id}`,
          serviceId: input.id,
          forwardId: `forward-${input.id}`,
          state: input.observation,
          source: "probe",
          error: null,
          firstObservedAt: AT,
          lastObservedAt: AT,
        },
  workspaceExpiresAt: null,
  workspaceTtlRenewedAt: null,
  workspaceTtlRenewalFailedAt: null,
  workspaceTtlRenewalError: null,
  endpoints: (input.browserUrls ?? []).map((browserUrl, index) => ({
    address: input.scope === "loopback" ? "127.0.0.1" : "10.0.0.5",
    authority: `${input.scope === "loopback" ? "127.0.0.1" : "10.0.0.5"}:${41000 + index}`,
    hostPort: 41000 + index,
    transport: "tcp",
    scope: input.scope ?? "private",
    browserUrl,
    mendAuthentication: "none",
  })),
  previousEndpoints: [],
});

/** A session with a change, two previews and four Services, one of them another session's. */
const attachedMend = (route: string): Answer => {
  switch (route) {
    case `/api/sessions/${SESSION}/inbox-row`:
      return { status: 200, body: inboxRow() };
    case `/api/changes/${CHANGE}/stats`:
      return { status: 200, body: { files: 4, additions: 120, deletions: 7 } };
    case `/api/changes/${CHANGE}/comments`:
      return {
        status: 200,
        body: [comment("c1", "open"), comment("c2", "open"), comment("c3", "addressed")],
      };
    case `/api/worktrees/${WORKTREE}/previews`:
      return {
        status: 200,
        body: {
          previews: [
            preview("preview-web", "web", "/preview-auth?preview=preview-web&path=%2F", [
              "web · reachable",
              "observed 1 min ago",
            ]),
            preview("preview-docs", "docs", null, []),
          ],
          unprepared: null,
        },
      };
    case "/api/services":
      return {
        status: 200,
        body: [
          service({
            id: "s-web",
            sessionId: SESSION,
            name: "web",
            attempt: "running",
            forward: "bound",
            observation: "reachable",
            browserUrls: [null, "http://dev:hunter2@10.0.0.5:41001/"],
          }),
          service({
            id: "s-api",
            sessionId: SESSION,
            name: "api",
            attempt: "starting",
            forward: "binding",
            browserUrls: ["/services/api/"],
          }),
          service({ id: "s-db", sessionId: SESSION, name: "db", forward: "failed" }),
          service({ id: "s-worker", sessionId: SESSION, name: "worker" }),
          service({
            id: "s-vite",
            sessionId: SESSION,
            name: "vite",
            attempt: "running",
            forward: "bound",
            observation: "reachable",
            browserUrls: ["http://127.0.0.1:41000/"],
            scope: "loopback",
          }),
          service({ id: "s-else", sessionId: OTHER_SESSION, name: "elsewhere", forward: "bound" }),
        ],
      };
    default:
      return { status: 404, body: { _tag: "NotFound", id: route } };
  }
};

const recorded = Ref.makeUnsafe<ReadonlyArray<string>>([]);

/** An `HttpClient` that answers as a Mend server would, and records the paths it was asked. */
const stubbedMend = (
  answer: (route: string) => Answer,
  /** Told when a request goes unanswered, so a test moves the clock only once one waits. */
  silenced: Deferred.Deferred<void>,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        yield* Ref.update(recorded, (all) => [...all, url.pathname]);
        const answered = answer(url.pathname);
        if (answered === "silent") {
          yield* Deferred.succeed(silenced, undefined);
          return yield* Effect.never;
        }
        if (answered === "unreachable")
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("ECONNREFUSED"),
            }),
          });
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(answered.body), {
            status: answered.status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );

/** The login of a person who signed in to `http://mend.test`, its URL carrying a user name too. */
const signedIn: MendLogin = {
  url: "http://ann:pw@mend.test/",
  token: Redacted.make(SECRET),
};

/** A registry in a folder of its own, holding `rows`. */
const registryWith = (rows: ReadonlyArray<RegistryRow>): Layer.Layer<Registry> =>
  Layer.effect(
    Registry,
    Effect.gen(function* () {
      const registry = yield* Registry;
      // A row the test cannot write is a broken test, not a case.
      yield* Effect.forEach(rows, (entry) => registry.put(entry)).pipe(Effect.orDie);
      return registry;
    }),
  ).pipe(
    Layer.provide(Registry.layer),
    Layer.provide(
      Layer.effect(
        AcpSettings,
        Effect.acquireRelease(
          Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-status-"))),
          (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })),
        ).pipe(
          Effect.map((directory) =>
            AcpSettings.of({
              harness: "codex",
              project: null,
              client: null,
              mirror: true,
              threadId: null,
              bb: false,
              stateDirectory: directory,
              version: "test",
            }),
          ),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const row = (localId: string, fields: Partial<RegistryRow> = {}): RegistryRow => ({
  localId,
  sessionId: SESSION,
  worktreeId: WORKTREE,
  server: "http://mend.test",
  cwd: "/home/ann/app",
  threadId: "thread-1",
  client: "paseo",
  harness: "codex",
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});

/** `mend acp status` over a registry, a login and a stubbed Mend. */
const status = (
  query: AcpStatusQuery,
  world: {
    readonly rows?: ReadonlyArray<RegistryRow>;
    readonly login?: MendLogin;
    readonly mend?: (route: string) => Answer;
    readonly silenced?: Deferred.Deferred<void>;
    readonly lineCounts?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    yield* Ref.set(recorded, []);
    return yield* readAcpStatus(query, { lineCounts: world.lineCounts ?? true });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        registryWith(world.rows ?? []),
        StatusSource.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AcpLogin,
                AcpLogin.of({ read: Effect.succeed(world.login ?? signedIn) }),
              ),
              stubbedMend(world.mend ?? attachedMend, world.silenced ?? Deferred.makeUnsafe()),
            ),
          ),
        ),
      ),
    ),
  );

const LOCAL = "mend-acp-0b6c9a52-8f0e-4e1f-9a43-7d2f1f2c1e11";

describe("mend acp status", () => {
  it.effect("reads the session, its change, previews and Services, as the contract says", () =>
    Effect.gen(function* () {
      const answer = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        { rows: [row(LOCAL)] },
      );
      expect(answer).toEqual({
        state: "attached",
        acpSessionId: LOCAL,
        server: "mend.test",
        session: {
          id: SESSION,
          title: "Fix the login redirect",
          harness: "codex",
          status: "waiting",
          // A command's text is left out: where a credential is likeliest to be.
          ask: { kind: "command", subject: null },
          failure: null,
          activity: null,
          turnOpen: false,
        },
        change: { files: 4, additions: 120, deletions: 7, openComments: 2 },
        previews: [
          {
            name: "web",
            state: "web · reachable",
            // Mend's relative address, resolved against the login's server, its user name dropped.
            url: "http://mend.test/preview-auth?preview=preview-web&path=%2F",
          },
          { name: "docs", state: null, url: null },
        ],
        previewsUnprepared: null,
        services: [
          // The first endpoint a browser opens, without the user name and password it carried.
          {
            name: "web",
            state: "reachable",
            url: "http://10.0.0.5:41001/",
            reach: "link",
            connect: null,
          },
          // Not observed yet: its attempt's state; a relative address resolved against the server.
          {
            name: "api",
            state: "starting",
            url: "http://mend.test/services/api/",
            reach: "link",
            connect: null,
          },
          // No attempt: its forward's state.
          { name: "db", state: "failed", url: null, reach: "none", connect: null },
          { name: "worker", state: "unknown", url: null, reach: "none", connect: null },
          // Only on the Mend host's loopback: no link a phone could open, the tunnel's command.
          {
            name: "vite",
            state: "reachable",
            url: null,
            reach: "tunnel",
            connect: "mend service connect vite",
          },
        ],
        links: {
          session: `http://mend.test/sessions/${SESSION}`,
          review: `http://mend.test/sessions/${SESSION}/change`,
        },
        linksReach: "anywhere",
      });
      // What a plugin parses decodes with the contract, and carries no credential.
      const printed = JSON.stringify(answer);
      expect(Schema.decodeUnknownSync(AcpStatus)(JSON.parse(printed))).toEqual(answer);
      expect(printed).not.toContain(SECRET);
      expect(printed).not.toMatch(/token|hunter2|ann:pw|:pw@/);
    }),
  );

  it.effect("names a span for each read it makes of Mend", () =>
    Effect.gen(function* () {
      const spans: Array<string> = [];
      const recording = Tracer.make({
        span(options) {
          spans.push(options.name);
          return Tracer.nativeTracer.span(options);
        },
      });
      yield* status({ _tag: "Session", acpSessionId: LOCAL }, { rows: [row(LOCAL)] }).pipe(
        Effect.provideService(Tracer.Tracer, recording),
      );
      expect(spans).toEqual(
        expect.arrayContaining([
          "AcpStatus.read",
          "StatusSource.inboxRow",
          "StatusSource.changeStats",
          "StatusSource.comments",
          "StatusSource.previews",
        ]),
      );
    }),
  );

  it.effect("keeps a question's words, and says links on a loopback server open only here", () =>
    Effect.gen(function* () {
      const answer = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL, { server: "http://127.0.0.1:3105" })],
          login: { ...signedIn, url: "http://127.0.0.1:3105" },
          mend: (route) =>
            route === `/api/sessions/${SESSION}/inbox-row`
              ? {
                  status: 200,
                  body: {
                    ...inboxRow(),
                    ask: { kind: "question", subject: "Which colour?" },
                    activity: { kind: "command", subject: "curl -H 'Authorization: Bearer x'" },
                  },
                }
              : attachedMend(route),
        },
      );
      expect(answer).toMatchObject({
        session: {
          ask: { kind: "question", subject: "Which colour?" },
          activity: { kind: "command", subject: null },
        },
        linksReach: "this-machine",
      });
    }),
  );

  it.effect("says no change, and reads none, before the worktree has one", () =>
    Effect.gen(function* () {
      const answer = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL)],
          mend: (route) =>
            route === `/api/sessions/${SESSION}/inbox-row`
              ? { status: 200, body: inboxRow({ annotation: null }) }
              : attachedMend(route),
        },
      );
      expect(answer).toMatchObject({
        state: "attached",
        change: null,
        links: { review: null },
      });
      expect(yield* Ref.get(recorded)).not.toContainEqual(expect.stringContaining("/api/changes/"));
    }),
  );

  it.effect("leaves out the line counts, and the git run behind them, when asked to", () =>
    Effect.gen(function* () {
      const answer = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        { rows: [row(LOCAL)], lineCounts: false },
      );
      expect(answer).toMatchObject({
        state: "attached",
        change: { files: inboxFileCount, additions: null, deletions: null, openComments: 2 },
      });
      expect(yield* Ref.get(recorded)).not.toContainEqual(expect.stringMatching(/\/stats$/));
    }),
  );

  it.effect("answers no-session, asking nothing of Mend, when no Mend session is named", () =>
    Effect.gen(function* () {
      const signedOut: MendLogin = { url: "http://mend.test", token: null };
      // A row the first prompt has not given a session yet.
      expect(
        yield* status(
          { _tag: "Session", acpSessionId: LOCAL },
          { rows: [row(LOCAL, { sessionId: null })], login: signedOut },
        ),
      ).toEqual({ state: "no-session", acpSessionId: LOCAL });
      // A local id this machine has no row for.
      expect(yield* status({ _tag: "Session", acpSessionId: LOCAL }, { login: signedOut })).toEqual(
        { state: "no-session", acpSessionId: LOCAL },
      );
      // A thread that never opened a session, beside another tool's with the same thread id.
      expect(
        yield* status(
          { _tag: "Thread", client: "bb", threadId: "thread-1" },
          { rows: [row(LOCAL)], login: signedOut },
        ),
      ).toEqual({ state: "no-session", acpSessionId: null });
      expect(yield* Ref.get(recorded)).toEqual([]);
    }),
  );

  it.effect("finds a thread's newest row", () =>
    Effect.gen(function* () {
      const older = "mend-acp-older";
      const newer = "mend-acp-newer";
      const answer = yield* status(
        { _tag: "Thread", client: "paseo", threadId: "thread-1" },
        {
          rows: [
            row(older, { sessionId: OTHER_SESSION, updatedAt: "2026-12-07T09:00:00.000Z" }),
            row(newer, { updatedAt: "2026-12-07T11:00:00.000Z" }),
          ],
        },
      );
      expect(answer).toMatchObject({
        state: "attached",
        acpSessionId: newer,
        session: { id: SESSION },
      });
    }),
  );

  it.effect("reads a session the tool imported by its Mend session id, with no row", () =>
    Effect.gen(function* () {
      const answer = yield* status({ _tag: "Session", acpSessionId: SESSION });
      expect(answer).toMatchObject({ state: "attached", acpSessionId: SESSION });
    }),
  );

  it.effect("answers gone when Mend no longer shows this login the session", () =>
    Effect.gen(function* () {
      const answer = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL)],
          mend: (route) =>
            route === `/api/sessions/${SESSION}/inbox-row`
              ? { status: 404, body: { _tag: "NotFound", id: SESSION } }
              : attachedMend(route),
        },
      );
      expect(answer).toEqual({ state: "gone", acpSessionId: LOCAL, sessionId: SESSION });
    }),
  );

  it.effect("refuses a session recorded against another server, naming both hosts", () =>
    Effect.gen(function* () {
      const failure = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        { rows: [row(LOCAL, { server: "https://other.example:8443" })] },
      ).pipe(Effect.flip);
      expect(failure.code).toBe("other_server");
      expect(failure.message).toContain("other.example:8443");
      expect(failure.message).toContain("mend.test");
      expect(failure.message).not.toMatch(/ann|pw|https?:\/\//);
      expect(yield* Ref.get(recorded)).toEqual([]);
    }),
  );

  it.effect("fails signed out on a 401, and with no login asks Mend nothing", () =>
    Effect.gen(function* () {
      const refused = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL)],
          mend: () => ({ status: 401, body: { _tag: "Unauthorized", message: "Sign in" } }),
        },
      ).pipe(Effect.flip);
      expect(refused.code).toBe("signed_out");
      const none = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        { rows: [row(LOCAL)], login: { url: "http://mend.test", token: null } },
      ).pipe(Effect.flip);
      expect(none.code).toBe("signed_out");
      expect(yield* Ref.get(recorded)).toEqual([]);
    }),
  );

  it.effect(
    "fails unreachable when Mend does not answer, or answers what this mend cannot read",
    () =>
      Effect.gen(function* () {
        const query: AcpStatusQuery = { _tag: "Session", acpSessionId: LOCAL };
        const down = yield* status(query, { rows: [row(LOCAL)], mend: () => "unreachable" }).pipe(
          Effect.flip,
        );
        expect(down.code).toBe("unreachable");
        const garbled = yield* status(query, {
          rows: [row(LOCAL)],
          mend: (route) =>
            route === `/api/changes/${CHANGE}/stats`
              ? { status: 200, body: { files: "four" } }
              : attachedMend(route),
        }).pipe(Effect.flip);
        expect(garbled.code).toBe("unreachable");
      }),
  );

  it.effect("fails unreachable once Mend has said nothing for 10 s", () =>
    Effect.gen(function* () {
      const silenced = yield* Deferred.make<void>();
      const fiber = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL)],
          mend: (route) => (route === "/api/services" ? "silent" : attachedMend(route)),
          silenced,
        },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(silenced);
      yield* TestClock.adjust("9 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);
      expect(failure.code).toBe("unreachable");
      expect(failure.message).toContain("10 s");
    }),
  );

  it.effect("fails refused, in Mend's words, when Mend refuses one of the reads", () =>
    Effect.gen(function* () {
      const failure = yield* status(
        { _tag: "Session", acpSessionId: LOCAL },
        {
          rows: [row(LOCAL)],
          mend: (route) =>
            route === `/api/changes/${CHANGE}/stats`
              ? {
                  status: 422,
                  body: {
                    _tag: "StoreFailure",
                    message: "the change's last capture cannot be restored",
                  },
                }
              : attachedMend(route),
        },
      ).pipe(Effect.flip);
      expect(failure.code).toBe("refused");
      expect(failure.message).toContain("the change's last capture cannot be restored");
    }),
  );
});

import { SessionRunsRepo, SessionExecutorsRepo } from "@mend/db";
import {
  OrganizationId,
  ProjectId,
  SealantRunId,
  SealantWorkspaceId,
  SessionId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { Session, SessionRun } from "@mend/domain/workbench";
import {
  asSealantUser,
  type SealantPlatformError,
  SealantPrincipal,
  type SealantPlatformServices,
} from "@mend/sealant";
import { principalSealantPlatformMock, sealantPlatform } from "@mend/sealant/test-client";
import { claudeCode } from "@sealant/sdk";
import { Effect, Layer, ManagedRuntime, Result, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { WorkspaceCaller } from "../src/workspace-caller.ts";
import { SealantPlatformByWorkspaceCreatorLayer } from "../src/workspace-creator-platform.ts";

const now = () => new Date("2026-10-06T10:00:00.000Z");
const WORKTREE = WorktreeId.make("wt-1");
const PROJECT = ProjectId.make("proj-1");
const HOLDER_WORKSPACE = "ws-holder";

const sessionOf = (id: string, ownerUserId: string, workspaceId: string | null) =>
  new Session({
    id: SessionId.make(id),
    projectId: PROJECT,
    worktreeId: WORKTREE,
    harness: "claude",
    providerSessionId: null,
    label: null,
    worktree: "together",
    branch: "mend/together",
    baseSha: Sha.make("base-sha"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: workspaceId === null ? null : SealantWorkspaceId.make(workspaceId),
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId,
    hasTranscript: null,
    status: "running",
    summary: null,
    lastSeenSequence: 0n,
    recordHistoryComplete: false,
    startedAt: now(),
    settledAt: null,
    createdAt: now(),
    updatedAt: now(),
  });

// The client is addressed by ids alone; the platform beneath is a mock.
const workspace = { id: HOLDER_WORKSPACE };
const run = { id: "run-joined" };

const joinedRun = new SessionRun({
  sealantRunId: SealantRunId.make("run-joined"),
  sessionId: SessionId.make("s-bob"),
  ordinal: 1,
  harness: "claude",
  sealantWorkspaceId: SealantWorkspaceId.make(HOLDER_WORKSPACE),
  sealantSessionId: null,
  status: "running",
  summary: null,
  lastSeenSequence: 0n,
  environmentRevision: null,
  environmentVariableNames: null,
  secretRevision: null,
  secretNames: null,
  clusterBindingRevision: null,
  clusterBindingNames: null,
  clusterServiceAccount: null,
  startedAt: now(),
  settledAt: null,
  createdAt: now(),
  updatedAt: now(),
});

/**
 * Alice launched the holder's executor; Bob joined it; Carol is a member with no session in the
 * worktree. The platform beneath records whose principal each call was made under, and how often
 * Mend asked who created a workspace.
 */
const world = (
  options: {
    readonly visibility?: "shared" | "private";
    readonly projectCreator?: string;
    /** The holder's executor is a standby nobody has claimed yet: no creator on record. */
    readonly unclaimed?: { claimed: boolean };
  } = {},
) => {
  const asked: Array<string> = [];
  const creatorReads: Array<string> = [];
  const members = new Set(["alice", "bob", "carol"]);
  const record = (method: string) =>
    Effect.map(SealantPrincipal, (principal) => {
      asked.push(`${method} ${principal.kind === "none" ? "none" : principal.userId}`);
    });
  const holder = sessionOf("s-alice", "alice", HOLDER_WORKSPACE);
  const platform = principalSealantPlatformMock({
    workspaceStatus: () => record("workspaceStatus").pipe(Effect.as("ready" as const)),
    exec: () =>
      record("exec").pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "", runId: run.id })),
    stopWorkspace: () =>
      record("stopWorkspace").pipe(
        Effect.as({ state: "stopped" as const, retained: null, completion: null }),
      ),
    startHarness: () =>
      record("startHarness").pipe(
        Effect.as({ id: run.id, status: "running" as const, exitCode: null, errorMessage: null }),
      ),
    findWorkspaceByKey: () =>
      record("findWorkspaceByKey").pipe(Effect.as({ kind: "none" as const })),
    recordStream: () => Stream.unwrap(record("recordStream").pipe(Effect.as(Stream.empty))),
  });
  const roleOf = (userId: string) => (members.has(userId) ? ("member" as const) : null);
  const repos = Layer.mergeAll(
    Layer.mock(SessionExecutorsRepo, {
      executorSessionOf: (workspaceId) =>
        Effect.sync(() => {
          creatorReads.push(workspaceId);
          return workspaceId === HOLDER_WORKSPACE && options.unclaimed?.claimed !== false
            ? holder
            : null;
        }),
      executorAccessOf: (workspaceId, asker) =>
        Effect.succeed(
          workspaceId === HOLDER_WORKSPACE && options.unclaimed?.claimed !== false
            ? {
                creatorUserId: "alice",
                project: {
                  organizationId: OrganizationId.make("org-test"),
                  visibility: options.visibility ?? "shared",
                  createdByUserId: options.projectCreator ?? "alice",
                },
                creatorRole: roleOf("alice"),
                askerRole: roleOf(asker),
              }
            : null,
        ),
    }),
    Layer.mock(SessionRunsRepo, {
      bySealantRunId: (id) => Effect.succeed(id === joinedRun.sealantRunId ? joinedRun : null),
    }),
  );
  const layer = SealantPlatformByWorkspaceCreatorLayer.pipe(
    Layer.provideMerge(WorkspaceCaller.layer),
    Layer.provide(platform),
    Layer.provide(repos),
  );
  // One client for the whole world, as the server has: its caches live as long as it does.
  const runtime = ManagedRuntime.make(layer);
  const runAs = <A, E>(
    userId: string | null,
    effect: Effect.Effect<A, E, SealantPlatformServices | WorkspaceCaller>,
  ) => runtime.runPromise(effect.pipe(asSealantUser(userId), Effect.result));
  return { asked, creatorReads, members, runAs };
};

const lookup = Effect.flatMap(sealantPlatform, (client) =>
  client.workspaceStatus(HOLDER_WORKSPACE),
);
const exec = Effect.flatMap(sealantPlatform, (client) => client.exec(workspace.id, ["ls"]));
const codeOf = <A>(result: Result.Result<A, SealantPlatformError>) =>
  Result.isFailure(result) ? result.failure.code : "answered";

describe("WorkspaceCaller: whose platform identity a call about a workspace runs as", () => {
  it("lends the creator's identity to a joiner who may work there, and asks the creator as herself", async () => {
    const { asked, runAs } = world();
    await runAs("bob", Effect.andThen(lookup, exec));
    await runAs("alice", Effect.andThen(lookup, exec));
    expect(asked).toEqual([
      "workspaceStatus alice",
      "exec alice",
      "workspaceStatus alice",
      "exec alice",
    ]);
  });

  it("refuses an act for someone who may not work there, but observes and ends as the creator", async () => {
    const { asked, members, runAs } = world();
    members.delete("bob");
    const acted = await runAs("bob", exec);
    await runAs("bob", lookup);
    await runAs(
      "bob",
      Effect.flatMap(sealantPlatform, (client) => client.stopWorkspace(workspace.id)),
    );
    // Nobody outside the organization is lent anything either, nor is nobody.
    const outsider = await runAs("dave", exec);
    await runAs(null, lookup);
    expect([codeOf(acted), codeOf(outsider)]).toEqual(["no_standing", "no_standing"]);
    expect(asked).toEqual(["workspaceStatus alice", "stopWorkspace alice", "workspaceStatus none"]);
  });

  it("lends nothing once the creator lost access: acts are refused, the executor can still be ended", async () => {
    const { asked, members, runAs } = world();
    members.delete("alice");
    const acted = await runAs("bob", exec);
    await runAs(
      "bob",
      Effect.flatMap(sealantPlatform, (client) => client.stopWorkspace(workspace.id)),
    );
    expect(codeOf(acted)).toBe("creator_no_access");
    expect(asked).toEqual(["stopWorkspace alice"]);
  });

  it("keeps lending to a project's creator when the executor creator loses sight of the project", async () => {
    const { asked, runAs } = world({ visibility: "private", projectCreator: "bob" });
    const result = await runAs(
      "bob",
      Effect.gen(function* () {
        const client = yield* sealantPlatform;
        return yield* client.exec(workspace.id, ["true"]);
      }),
    );
    expect(result._tag).toBe("Success");
    expect(asked).toEqual(["exec alice"]);
  });

  it("refuses an act in a private project for a member who cannot see it", async () => {
    const { asked, runAs } = world({ visibility: "private" });
    expect(codeOf(await runAs("bob", exec))).toBe("no_standing");
    expect(codeOf(await runAs("alice", exec))).toBe("answered");
    expect(asked).toEqual(["exec alice"]);
  });

  it("keeps calls that are a person's own with them: a create key is never asked as another", async () => {
    const { asked, runAs } = world();
    await runAs(
      "bob",
      Effect.flatMap(sealantPlatform, (client) => client.findWorkspaceByKey("launch-1")),
    );
    expect(asked).toEqual(["findWorkspaceByKey bob"]);
  });
  it("refuses a harness run in another person's workspace: it would spend the logins it was created with", async () => {
    const { asked, runAs } = world();
    const start = Effect.flatMap(sealantPlatform, (client) =>
      client.startHarness(workspace.id, claudeCode(), "go"),
    );
    const bob = await runAs("bob", start);
    const alice = await runAs("alice", start);
    expect(bob._tag).toBe("Failure");
    expect(bob._tag === "Failure" ? bob.failure.code : null).toBe("harness_login_not_yours");
    expect(alice._tag).toBe("Success");
    expect(asked).toEqual(["startHarness alice"]);
  });

  it("streams a run's record as the creator of the workspace the run is in", async () => {
    const { asked, runAs } = world();
    await runAs(
      "bob",
      Effect.flatMap(sealantPlatform, (client) => Stream.runDrain(client.recordStream(run.id))),
    );
    expect(asked).toEqual(["recordStream alice"]);
  });

  it("asks as the principal about a workspace whose creator Mend has not recorded, and believes that a while", async () => {
    const { asked, creatorReads, runAs } = world();
    const unknown = Effect.flatMap(sealantPlatform, (client) =>
      client.workspaceStatus("ws-unknown"),
    );
    await runAs("bob", unknown);
    await runAs("bob", unknown);
    await runAs("bob", lookup);
    await runAs("bob", lookup);
    expect(asked).toEqual([
      "workspaceStatus bob",
      "workspaceStatus bob",
      "workspaceStatus alice",
      "workspaceStatus alice",
    ]);
    // One read each: "none on record" is kept for a while, a creator for good.
    expect(creatorReads).toEqual(["ws-unknown", HOLDER_WORKSPACE]);
  });

  it('a join right after a standby\'s claim reaches the creator: the claim clears the earlier "none on record"', async () => {
    const standby = { claimed: false };
    const { asked, runAs } = world({ unclaimed: standby });
    // The pool probes its standby as its owner before any session names it: none on record.
    await runAs("alice", lookup);
    // Alice's launch claims it; Mend records her as its creator and says so.
    standby.claimed = true;
    await runAs(
      null,
      Effect.flatMap(WorkspaceCaller, (caller) => caller.recorded(HOLDER_WORKSPACE, "alice")),
    );
    // Bob joins within the 10 s a miss is believed for.
    await runAs("bob", Effect.andThen(lookup, exec));
    expect(asked).toEqual(["workspaceStatus alice", "workspaceStatus alice", "exec alice"]);
  });

  it("an act never rests on a cached miss, and mayAct checks without running anything", async () => {
    const standby = { claimed: false };
    const { asked, members, runAs } = world({ unclaimed: standby });
    await runAs("bob", lookup);
    standby.claimed = true;
    // No word of the claim reached this caller: the act reads the record again.
    await runAs("bob", exec);
    members.delete("bob");
    const may = await runAs(
      "bob",
      Effect.flatMap(WorkspaceCaller, (caller) => caller.mayAct(HOLDER_WORKSPACE)),
    );
    expect(asked).toEqual(["workspaceStatus bob", "exec alice"]);
    expect(codeOf(may)).toBe("no_standing");
  });
});

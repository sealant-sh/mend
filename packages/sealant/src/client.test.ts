import { SealantApiError } from "@sealant/sdk";
import { RunNotFoundError, WorkspaceUnauthorizedError } from "@sealant/sdk/effect";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { imageBuildFailure, platformErrorCode, toPlatformError } from "./platform-call.ts";
import {
  bootedImageOf,
  captureDrainOf,
  captureStatusOf,
  executorScopeOf,
  launchedRuntimeOf,
  type PlatformWorkspaceDetails,
  runtimeDeadlineOf,
  runChangesOf,
  runtimeResourceIdOf,
  stopWith,
  type WorkspaceStopOptions,
  workspaceByKeyOf,
  workspaceCreateFenceOf,
  workspacePhaseOf,
  workspaceStopAnswerOf,
  workspaceStopStateOf,
} from "./platform-readings.ts";
import { SealantPlatformError } from "./errors.ts";

/**
 * The engine branches on the platform's STABLE codes (`workspace-docker-unsupported`,
 * `runtime-env-references-unsupported`). The SDK reports a typed contract error's TAG as its
 * `code` and keeps the decoded error as `cause`; the stable code must win, on every shape the
 * client can receive. The decoded contract error is modelled as what it is at runtime: a record
 * with `_tag`, `code` and `message`.
 */
describe("platformErrorCode", () => {
  const contractError = {
    _tag: "WorkspaceDockerServiceUnsupportedError",
    code: "workspace-docker-unsupported",
    message: "no Docker here",
  };

  it("prefers the body code over the SDK's tag code", () => {
    const sdkError = new SealantApiError("no Docker here", {
      code: contractError._tag,
      status: 422,
      cause: contractError,
    });
    expect(sdkError.code).toBe("WorkspaceDockerServiceUnsupportedError");
    expect(platformErrorCode(sdkError)).toBe("workspace-docker-unsupported");
  });

  it("reads the body code off a bare contract error (Effect-native operations)", () => {
    expect(platformErrorCode(contractError)).toBe("workspace-docker-unsupported");
  });

  it("falls back to the SDK code, then the tag, then UNKNOWN", () => {
    expect(platformErrorCode(new SealantApiError("boom", { code: "api_error", status: 500 }))).toBe(
      "api_error",
    );
    expect(platformErrorCode({ _tag: "SomethingElse", message: "x" })).toBe("SomethingElse");
    expect(platformErrorCode(new Error("plain"))).toBe("UNKNOWN");
  });

  it("carries a refused account's stable reason and provider, never its words (sealant#335)", () => {
    const refused = new SealantApiError('No codex connected account matches "default".', {
      code: "WorkspaceNotFoundError",
      status: 404,
      reason: "connected-account-missing",
      provider: "codex",
    });
    const error = toPlatformError(refused);
    expect(error.code).toBe("connected-account-missing");
    expect(error.provider).toBe("codex");
    expect(error.status).toBe(404);
    // Anything without a provider carries none.
    expect(toPlatformError(new Error("plain")).provider).toBeUndefined();
  });

  // The Effect SDK fails with the contract's own errors, whose status is on their class: read as
  // null, a run sealant no longer knows was never "gone" and its supervisor retried for good.
  it("carries the HTTP status of a contract error from an Effect-native operation", () => {
    expect(toPlatformError(new RunNotFoundError({ message: "Run r-1 not found." })).status).toBe(
      404,
    );
    expect(
      toPlatformError(new WorkspaceUnauthorizedError({ message: "Credential refused." })).status,
    ).toBe(401);
    // A record that only looks like one names no status.
    expect(toPlatformError({ _tag: "RunNotFoundError", message: "x" }).status).toBeNull();
  });
});

/**
 * A stop's answer (sealant's `WorkspaceStopResult`): only `stopped` is a termination. SDK 0.37.2
 * resolves nothing, which is a stop asked and nothing more known.
 */
describe("workspaceStopStateOf", () => {
  it("reads the platform's four states and nothing else", () => {
    expect(workspaceStopStateOf({ state: "stopped" })).toBe("stopped");
    expect(workspaceStopStateOf({ state: "draining", drain: {} })).toBe("draining");
    expect(workspaceStopStateOf({ state: "kept" })).toBe("kept");
    expect(workspaceStopStateOf({ state: "requested" })).toBe("requested");
    expect(workspaceStopStateOf(undefined)).toBe("requested");
    expect(workspaceStopStateOf({ state: "gone" })).toBe("requested");
  });
});

/** A read of the workspace as sealant answers `GET /v1/workspaces/:id`, with `fields` over it. */
const details = (fields: Partial<PlatformWorkspaceDetails> = {}): PlatformWorkspaceDetails => ({
  workspaceId: "ws-1",
  name: "mend-test",
  ownerUserId: "su-1",
  status: "ready",
  registryId: "default",
  repository: "repo.git",
  tag: "latest",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  ...fields,
});

/** A runtime record as sealant reports one, with `fields` over it. */
const runtime = (
  fields: Partial<NonNullable<PlatformWorkspaceDetails["runtime"]>> = {},
): NonNullable<PlatformWorkspaceDetails["runtime"]> => ({
  adapter: "docker",
  resourceId: "c0ffee",
  reference: "mend-ws-1",
  status: "running",
  ...fields,
});

describe("captureStatusOf", () => {
  const status = {
    epoch: 3,
    worktreeId: "wt-1",
    pending: 1,
    stagedBytes: 10,
    uploadedObjects: 2,
    uploadedBytes: 20,
    registered: 2,
    fenced: false,
    paused: false,
    refused: [],
    lastSnapError: "EIO: tree/db.sqlite",
    snapFailingSinceUnixMs: 1_790_000_000_000,
  };

  it("reads sealant's capture status as it is, with the fields the SDK does not type yet", async () => {
    expect(await Effect.runPromise(captureStatusOf(status))).toEqual(status);
  });

  it("reads a control plane's answer without `refused` as refusing nothing, as the SDK does", async () => {
    const { refused: _refused, ...older } = status;
    expect(await Effect.runPromise(captureStatusOf(older))).toEqual(status);
  });

  it("refuses an answer without what Mend reads", async () => {
    const error = await Effect.runPromise(Effect.flip(captureStatusOf({ pending: 1 })));
    expect(error.code).toBe("capture_status_unreadable");
  });
});

describe("runtimeDeadlineOf", () => {
  it("reads the platform's deadline, and null where the runtime has none or there is no runtime", () => {
    const at = "2026-09-28T08:00:00.000Z";
    expect(runtimeDeadlineOf(details({ runtime: runtime({ deadline: at }) }))).toEqual(
      new Date(at),
    );
    expect(runtimeDeadlineOf(details({ runtime: runtime({ deadline: null }) }))).toBeNull();
    expect(runtimeDeadlineOf(details({ runtime: runtime({ deadline: "not a time" }) }))).toBeNull();
    expect(runtimeDeadlineOf(details())).toBeNull();
  });
});

describe("bootedImageOf", () => {
  const image = {
    reference: "registry/mend:1",
    digestReference: "registry/mend@sha256:a",
    digest: "sha256:a",
  };

  it("names the image by its digest, else its reference, and null when none is published", () => {
    expect(bootedImageOf(details({ publishedImage: image }))).toBe("sha256:a");
    expect(bootedImageOf(details({ publishedImage: { ...image, digest: "" } }))).toBe(
      "registry/mend:1",
    );
    expect(bootedImageOf(details())).toBeNull();
  });
});

describe("workspacePhaseOf (sealant#342)", () => {
  it("reads the launch phase with how far its image build got, and null when none is reported", () => {
    expect(
      workspacePhaseOf(
        details({
          phase: {
            name: "image-build",
            since: "2026-11-29T00:00:00.000Z",
            imageBuild: { step: 3, steps: 12, progressAt: "2026-11-29T00:01:00.000Z" },
          },
        }),
      ),
    ).toEqual({
      name: "image-build",
      since: "2026-11-29T00:00:00.000Z",
      imageBuild: { step: 3, steps: 12, progressAt: "2026-11-29T00:01:00.000Z" },
    });
    expect(workspacePhaseOf(details())).toBeNull();
  });
});

describe("workspaceStopAnswerOf", () => {
  it("reads a kept executor retained for recovery, and what became of a completion", () => {
    expect(
      workspaceStopAnswerOf({
        state: "kept",
        drain: {
          state: "kept",
          retained: {
            since: "x",
            reason: "ended without a complete final flush",
            recoverable: true,
          },
        },
        completion: { outcome: "ignored", detail: "not the current executor" },
      }),
    ).toEqual({
      state: "kept",
      retained: { reason: "ended without a complete final flush", recoverable: true },
      completion: { outcome: "ignored", detail: "not the current executor" },
    });
  });

  it("reads SDK 0.37.2's empty answer as requested and nothing more", () => {
    expect(workspaceStopAnswerOf(undefined)).toEqual({
      state: "requested",
      retained: null,
      completion: null,
    });
  });
});

describe("runtimeResourceIdOf", () => {
  it("names the executor sealant reports, only for the launch asked about, and nothing without one", () => {
    expect(runtimeResourceIdOf(details({ runtime: runtime() }))).toBe("c0ffee");
    expect(runtimeResourceIdOf(details({ runtime: runtime({ launchId: "l-1" }) }), "l-1")).toBe(
      "c0ffee",
    );
    // Another launch's runtime is another physical executor.
    expect(
      runtimeResourceIdOf(details({ runtime: runtime({ launchId: "l-2" }) }), "l-1"),
    ).toBeNull();
    // A record that names no launch is taken as it is.
    expect(runtimeResourceIdOf(details({ runtime: runtime() }), "l-1")).toBe("c0ffee");
    expect(runtimeResourceIdOf(details())).toBeNull();
  });
});

describe("executorScopeOf (SLNT-1332)", () => {
  it("reads the scope and launch the executor mounts, and whether it is kept for recovery", () => {
    expect(
      executorScopeOf(details({ runtime: runtime({ controlScope: "mend-1", launchId: "l-1" }) })),
    ).toEqual({ controlScope: "mend-1", launchId: "l-1", retained: false });
    expect(
      executorScopeOf(
        details({
          runtime: runtime({ controlScope: "mend-1", launchId: "l-1", status: "retained" }),
        }),
      ),
    ).toEqual({ controlScope: "mend-1", launchId: "l-1", retained: true });
    expect(executorScopeOf(details({ runtime: runtime({ controlScope: "mend-1" }) }))).toBeNull();
    expect(executorScopeOf(details())).toBeNull();
  });
});

describe("workspaceByKeyOf", () => {
  it("reads sealant's create state: found, cancelled, pending and none as nothing on record yet, anything else unknown", () => {
    expect(workspaceByKeyOf({ idempotencyKey: "k", state: "found", workspaceId: "ws-3" })).toEqual({
      kind: "found",
      workspaceId: "ws-3",
    });
    expect(workspaceByKeyOf({ idempotencyKey: "k", state: "cancelled" })).toEqual({
      kind: "cancelled",
    });
    expect(workspaceByKeyOf({ idempotencyKey: "k", state: "pending" })).toEqual({ kind: "none" });
    expect(workspaceByKeyOf({ idempotencyKey: "k", state: "none" })).toEqual({ kind: "none" });
    expect(workspaceByKeyOf({ idempotencyKey: "k", state: "later" })).toMatchObject({
      kind: "unknown",
    });
  });

  it("reads an answer it does not recognise as unknown, never as none (review 3 #21)", () => {
    for (const answer of [{}, { workspace: "ws-9" }, "ws-9", 42, true, null]) {
      expect(workspaceByKeyOf(answer).kind, JSON.stringify(answer)).toBe("unknown");
    }
  });
});

describe("workspaceCreateFenceOf", () => {
  it("reads a cancelled key, the workspace a create already made, and anything else as unknown", () => {
    const fence = workspaceCreateFenceOf;
    expect(fence({ cancelled: true })).toEqual({ kind: "cancelled" });
    expect(fence({ idempotencyKey: "k", state: "cancelled" })).toEqual({ kind: "cancelled" });
    expect(
      fence({ idempotencyKey: "k", state: "found", workspaceId: "ws-7", launchId: "k" }),
    ).toEqual({ kind: "found", workspaceId: "ws-7" });
    expect(fence({ idempotencyKey: "k", state: "pending" })).toEqual({
      kind: "open",
      state: "pending",
    });
    expect(fence({ idempotencyKey: "k", state: "gone-away" })).toMatchObject({ kind: "unknown" });
    expect(fence({ workspaceId: "ws-9" })).toEqual({ kind: "found", workspaceId: "ws-9" });
    expect(fence({ id: "ws-8" })).toEqual({ kind: "found", workspaceId: "ws-8" });
    expect(fence(null)).toMatchObject({ kind: "unknown" });
    expect(fence({ cancelled: false })).toMatchObject({ kind: "unknown" });
  });
});

describe("stopWith", () => {
  it("hands sealant the completion attestation whole, the seal's time with it; no options, no argument", async () => {
    const asked: Array<ReadonlyArray<unknown>> = [];
    const workspace = {
      stop: (...args: ReadonlyArray<unknown>) => {
        asked.push(args);
        return Promise.resolve(undefined);
      },
    };
    const options: WorkspaceStopOptions = {
      completion: {
        captureN: 41,
        epoch: 3,
        executorId: "container-7f3a",
        launchId: "launch:s:1:k",
        sealedAt: "2026-09-28T00:00:11.000Z",
      },
    };
    await stopWith(workspace, options);
    await stopWith(workspace, undefined);
    expect(asked).toEqual([[options], []]);
  });
});

describe("launchedRuntimeOf (RC 3, 2026-10-11)", () => {
  it("says never only when sealant reports no runtime", () => {
    // An image build that failed launched no executor.
    expect(launchedRuntimeOf(details())).toBe("never");
    expect(launchedRuntimeOf(details({ runtime: runtime() }))).toBe("launched");
  });
});

describe("captureDrainOf (e2e9 F-A)", () => {
  it("reads a drain sealant ended, one it retains, and none", () => {
    expect(
      captureDrainOf(details({ captureDrain: { state: "stopped", detail: "exited on its own" } })),
    ).toEqual({ kind: "drain", state: "stopped", retained: false });
    expect(
      captureDrainOf(
        details({
          captureDrain: {
            state: "kept",
            retained: {
              since: "2026-09-28T00:00:00Z",
              reason: "x",
              recoverable: true,
              recoveryAttempts: 0,
            },
          },
        }),
      ),
    ).toEqual({ kind: "drain", state: "kept", retained: true });
    expect(captureDrainOf(details())).toEqual({ kind: "none" });
  });
});

describe("runChangesOf (sealant#313)", () => {
  const files = [{ path: "src/a.ts", change: "modified" as const }];

  it("carries a reading sealant made, with its diff", () => {
    expect(runChangesOf({ files, diff: "+a\n", available: true })).toEqual({
      files,
      diff: "+a\n",
      available: true,
      unavailableReason: null,
    });
  });

  it("carries a reading sealant never made, and why", () => {
    expect(
      runChangesOf({
        files: [],
        diff: "",
        available: false,
        unavailableReason: "reading the run's changes failed",
      }),
    ).toEqual({
      files: [],
      diff: "",
      available: false,
      unavailableReason: "reading the run's changes failed",
    });
  });

  it("reads a missing `available` (a control plane before sealant#313) as read, as the SDK does", () => {
    expect(runChangesOf({ files, diff: "+a\n" })).toEqual({
      files,
      diff: "+a\n",
      available: true,
      unavailableReason: null,
    });
  });
});

const failed = (code: string, message: string) =>
  imageBuildFailure(new SealantPlatformError({ code, status: null, message, cause: null }));

describe("an image build sealant gave up on (sealant#342)", () => {
  it("says it stalled or ran past its limit, with the SDK's words naming the step", () => {
    const stalled = failed(
      "workspace_image_build_stalled",
      "The image build for workspace ws-1 reported no progress for 15 min; it was at step 3/12 (RUN apt-get update && …).",
    );
    expect(stalled.code).toBe("workspace_image_build_stalled");
    expect(stalled.message).toBe(
      "the workspace image build stopped making progress, so nothing was started: The image build for workspace ws-1 reported no progress for 15 min; it was at step 3/12 (RUN apt-get update && …).",
    );
    expect(failed("workspace_image_build_timeout", "past 45 min").message).toBe(
      "the workspace image build ran past its time limit, so nothing was started: past 45 min",
    );
  });
  it("leaves any other failure as it is", () => {
    const other = new SealantPlatformError({
      code: "workspace_ready_timeout",
      status: null,
      message: "x",
      cause: null,
    });
    expect(imageBuildFailure(other)).toBe(other);
  });
});

import {
  PreviewId,
  PreviewLabel,
  ProjectId,
  SealantWorkspaceId,
  SessionId,
  ServiceId,
  SessionProcessId,
  WorktreeId,
} from "@mend/domain";
import {
  type PreviewGatewayResolution,
  type PreviewView,
  SessionProcess,
} from "@mend/domain/workbench";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids, NULL_OWNER_SESSION } from "../../test/support/tenancy-harness.ts";
import { PREVIEW_GATEWAY_DEFAULTS } from "../preview-gateway-settings.ts";

/**
 * Two sessions share one worktree (alice's, and a sibling with no owner), each with a preview of
 * its own. An embed grant for alice's session reads only alice's preview: the sibling's status,
 * open target and owning session never leave the server (docs/adr/0031, finding 4).
 */
const sharedA = ids("shared-a");
const FRAME = "http://127.0.0.1:38886";
const SIBLING_ATTEMPT = SessionProcessId.make("process-shared-a-sibling-web");

const view = (name: string): PreviewView => ({
  preview: {
    id: PreviewId.make(`preview-${name}`),
    projectId: ProjectId.make(sharedA.project),
    worktreeId: WorktreeId.make(sharedA.worktree),
    serviceName: name,
    label: PreviewLabel.make(`${name}aaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 26)),
    state: "kept",
    scope: "worktree",
  },
  binding:
    name === "web"
      ? {
          _tag: "Bound",
          serviceId: ServiceId.make(sharedA.service),
          attemptId: SessionProcessId.make(sharedA.process),
          host: "rewrite",
          dial: "session-bound",
        }
      : { _tag: "Unbound", reason: "no-live-attempt" },
});

const own = view("web");
const sibling = view("docs");

const resolutionOf = (each: PreviewView): PreviewGatewayResolution =>
  each === own
    ? {
        _tag: "Bound",
        revision: 0,
        attempt: {
          serviceId: ServiceId.make(sharedA.service),
          attemptId: SessionProcessId.make(sharedA.process),
          sessionId: SessionId.make(sharedA.session),
          workspaceId: SealantWorkspaceId.make("ws"),
          port: 3000,
          platformSessionId: "pty",
          host: "rewrite",
          dial: "session-bound",
        },
      }
    : {
        _tag: "Dormant",
        revision: 0,
        source: { serviceId: ServiceId.make("service-shared-a-sibling"), sourceAttemptId: SIBLING_ATTEMPT },
        workspaceId: null,
      };

let api: TenancyApi | null = null;
afterEach(async () => {
  await api?.dispose();
  api = null;
});

const world = async () => {
  const base = await createTenancyApi({}, {});
  const shell = base.world.processes.get(sharedA.process);
  await base.dispose();
  if (shell === undefined) throw new Error("the harness has no process for shared-a");
  api = await createTenancyApi(
    {},
    {
      previews: {
        _tag: "On",
        routing: { mode: "loopback-http", port: 3200 },
        gateway: { bind: "127.0.0.1", port: 3200, ...PREVIEW_GATEWAY_DEFAULTS },
      },
      processes: [
        new SessionProcess({
          ...shell,
          id: SIBLING_ATTEMPT,
          sessionId: NULL_OWNER_SESSION,
          label: "docs",
          argv: ["pnpm", "docs"],
        }),
      ],
      implement: {
        previews: {
          ensureForWorktree: () => Effect.succeed([own, sibling]),
          gatewaySnapshots: () =>
            Effect.succeed(
              new Map(
                [own, sibling].map((each) => [
                  each.preview.id,
                  { preview: each.preview, resolution: resolutionOf(each) },
                ]),
              ),
            ),
        },
        previewControls: { activityOf: () => Effect.succeed(null) },
        preparations: { latestForWorktree: () => Effect.succeed(null) },
        observations: { latestForService: () => Effect.succeed(null) },
      },
    },
  );
  return api;
};

const grantOf = async (on: TenancyApi) => {
  const minted = await on.request("alice", "POST", `/api/sessions/${sharedA.session}/embed-links`, {
    frameOrigin: FRAME,
  });
  const url = new URL((await minted.json()).url);
  const traded = await on.request(null, "POST", "/api/embed-links/redeem", {
    embedId: url.pathname.slice("/embed/".length),
    link: url.hash.slice(1),
  });
  return (await traded.json()).grant as string;
};

interface PreviewsRead {
  readonly previews: ReadonlyArray<{
    readonly preview: { readonly id: string };
    readonly boundTo: { readonly sessionId: string } | null;
  }>;
}

describe("a grant's previews of a worktree two sessions share", () => {
  it("lists its own session's preview and never the sibling's", async () => {
    const on = await world();
    const path = `/api/worktrees/${sharedA.worktree}/previews`;
    const first = await on.request("alice", "GET", path);
    expect(first.status).toBe(200);
    const signedIn: PreviewsRead = await first.json();
    // The person, signed in, sees both: the grant's read is narrower, not the data poorer.
    expect(signedIn.previews.map(({ preview }) => preview.id).toSorted()).toEqual(
      [own.preview.id, sibling.preview.id].toSorted(),
    );
    const grant = await grantOf(on);
    const framed = await on.request(null, "GET", path, undefined, {
      authorization: `Bearer ${grant}`,
    });
    expect(framed.status).toBe(200);
    const read: PreviewsRead = await framed.json();
    expect(read.previews.map(({ preview }) => preview.id)).toEqual([own.preview.id]);
    expect(JSON.stringify(read)).not.toContain(NULL_OWNER_SESSION);
    expect(JSON.stringify(read)).not.toContain(sibling.preview.id);
  });
});

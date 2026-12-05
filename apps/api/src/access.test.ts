import { NotFound, RemovalInProgress } from "@mend/api-contracts";
import {
  InstanceRolesRepo,
  OrganizationMembersRepo,
  ProjectNotFoundError,
  ProjectsRepo,
  type RetainedProject,
  ServicesRepo,
  SessionProcessesRepo,
  SessionsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import { OrganizationId, ProjectId } from "@mend/domain";
import {
  Organization,
  PURGING_PROJECT_WORK_REFUSED,
  REMOVED_PROJECT_WORK_REFUSED,
} from "@mend/domain/workbench";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";

import { makeProject } from "../test/support/tenancy-harness.ts";
import { ProjectAccess, ProjectAccessLive } from "./access.ts";

/**
 * A removed project's refusal is a typed failure of `ProjectAccess`, `RemovalInProgress` (409),
 * which every endpoint declares through the contract's `RemovalFence`. It used to be a defect the
 * error boundary recognised by its class; a route that caught defects for any other reason, or a
 * caller outside HTTP, never saw it as the refusal it is.
 */

const NOW = new Date("2026-11-01T10:00:00.000Z");
const ORGANIZATION = OrganizationId.make("org-access");
const REMOVED = ProjectId.make("proj-removed");

const organization = new Organization({
  id: ORGANIZATION,
  name: "Access",
  createdByUserId: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const retained = (state: RetainedProject["state"]): RetainedProject => ({
  project: makeProject({
    id: REMOVED,
    organizationId: ORGANIZATION,
    visibility: "shared",
    createdByUserId: "alice",
    storePath: "/store/removed",
  }),
  removedAt: NOW,
  removedByUserId: "alice",
  state,
});

/** `ProjectAccess` over a world with one member, alice, and one removed project in `state`. */
const accessOver = (state: RetainedProject["state"]) =>
  ProjectAccessLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(OrganizationMembersRepo, {
          membershipIn: () => Effect.succeed({ organization, role: "member", joinedAt: NOW }),
          activeMembership: () => Effect.succeed({ organization, role: "member", joinedAt: NOW }),
        }),
        Layer.mock(ProjectsRepo, {
          byId: (projectId) => Effect.fail(new ProjectNotFoundError({ projectId })),
          removedById: () => Effect.succeed(retained(state)),
        }),
        Layer.mock(InstanceRolesRepo, {}),
        Layer.mock(SessionsRepo, {}),
        Layer.mock(WorktreesRepo, {}),
        Layer.mock(WorktreeChangesRepo, {}),
        Layer.mock(SessionProcessesRepo, {}),
        Layer.mock(ServicesRepo, {}),
      ),
    ),
  );

const alice = { userId: "alice", organizationId: ORGANIZATION };

/** Why `projectAs` refused alice, inside a request with `method`; a defect fails the test. */
const refusalAs = (method: "GET" | "POST") =>
  Effect.flatMap(ProjectAccess, (access) => access.projectAs(alice, REMOVED)).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request("http://mend.test/api/x", { method })),
    ),
    Effect.flip,
  );

describe("ProjectAccess and a removed project", () => {
  it.effect("refuses a change with a typed RemovalInProgress saying to restore it", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalAs("POST");
      expect(refusal).toBeInstanceOf(RemovalInProgress);
      expect(refusal).toMatchObject({
        _tag: "RemovalInProgress",
        message: REMOVED_PROJECT_WORK_REFUSED,
      });
    }).pipe(Effect.provide(accessOver("removed"))),
  );

  it.effect("names the purge while the project is being deleted", () =>
    Effect.gen(function* () {
      expect(yield* refusalAs("POST")).toMatchObject({
        _tag: "RemovalInProgress",
        message: PURGING_PROJECT_WORK_REFUSED,
      });
    }).pipe(Effect.provide(accessOver("purging"))),
  );

  it.effect("reads as missing to a read", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalAs("GET");
      expect(refusal).toBeInstanceOf(NotFound);
      expect(refusal).toMatchObject({ _tag: "NotFound", id: REMOVED });
    }).pipe(Effect.provide(accessOver("removed"))),
  );
});

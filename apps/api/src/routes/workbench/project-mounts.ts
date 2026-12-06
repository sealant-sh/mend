import * as fs from "node:fs";

import { MendApi, NotFound, StoreFailure } from "@mend/api-contracts";
import { ProjectMountsRepo } from "@mend/db";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { TenancyConfig } from "../../tenancy.ts";
import { rewarmHotSessions, STORE_NAME } from "./shared.ts";

/** The blueprint's path shape, checked early so the failure names the field, not the launch. */
const isNormalizedAbsolutePath = (value: string): boolean =>
  value.startsWith("/") &&
  value !== "/" &&
  !value.endsWith("/") &&
  !value.includes("//") &&
  value.split("/").every((segment) => segment !== "." && segment !== "..");

export const ProjectMountsHandlers = HttpApiBuilder.group(MendApi, "projectMounts", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const mounts = yield* ProjectMountsRepo;
        yield* (yield* ProjectAccess).project(params.id);
        return yield* mounts.listForProject(params.id);
      }),
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const mounts = yield* ProjectMountsRepo;
        // Host paths are the operator's to hand out, on a single-organization install only
        // (docs/adr/0003): project membership must not grant access to the machine's filesystem.
        // Folders replace them for everyone else.
        const access = yield* ProjectAccess;
        yield* access.manageProject(params.id);
        yield* access.requireOperator(params.id);
        if ((yield* TenancyConfig).mode !== "single") {
          return yield* new NotFound({ id: params.id });
        }
        if (!STORE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable mount name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        if (!isNormalizedAbsolutePath(payload.hostPath)) {
          return yield* new StoreFailure({
            message: `Host path must be absolute and normalized (no "..", no trailing slash): ${payload.hostPath}`,
          });
        }
        const isDirectory = yield* Effect.promise(() =>
          fs.promises.stat(payload.hostPath).then(
            (stat) => stat.isDirectory(),
            () => false,
          ),
        );
        if (!isDirectory) {
          return yield* new StoreFailure({
            message: `Not a directory on this machine: ${payload.hostPath}`,
          });
        }
        const existing = yield* mounts.listForProject(params.id);
        const clash = existing.find(
          (mount) => mount.name === payload.name || mount.hostPath === payload.hostPath,
        );
        if (clash !== undefined) {
          return yield* new StoreFailure({
            message: `Already declared on this project: ${clash.name} (${clash.hostPath})`,
          });
        }
        const created = yield* mounts.create({
          projectId: params.id,
          name: payload.name,
          hostPath: payload.hostPath,
          readOnly: payload.readOnly,
        });
        yield* rewarmHotSessions(params.id);
        return created;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const mounts = yield* ProjectMountsRepo;
        const mount = yield* mounts
          .byId(params.mountId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.mountId })));
        if (mount.projectId !== params.id) {
          return yield* new NotFound({ id: params.mountId });
        }
        yield* mounts.remove(params.mountId);
        yield* rewarmHotSessions(params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectMounts">>(),
  Layer.satisfiesErrorType<never>(),
);

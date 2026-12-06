import { CurrentUser, MendApi, SettingsFailure } from "@mend/api-contracts";
import { OrganizationMembersRepo, SettingsRepo } from "@mend/db";
import { type WorkspaceImage, workspaceImagesEqual, MendSettings } from "@mend/domain";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { signInOf, ProjectAccess } from "../../access.ts";
import { HostEnvironment } from "../../services/host-environment.ts";
import {
  saveResolvedWorkspaceEnvironment,
  unresolvedPackagesMessage,
} from "../../services/workspace-environment.ts";
import { refuseUnrunnableEnvironment } from "../organization-settings.ts";

/**
 * One settings document; PUT replaces it (clients edit what GET returned). Machine settings are
 * the operator's (docs/adr/0003); every member reads them. An organization's owners set their own
 * defaults over them at `/organization/settings` (routes/organization-settings.ts).
 */
/**
 * The instance's environment is what organizations that set none inherit; the operator saving it
 * is refused where their own organization's sessions could not run it, as an owner would be.
 */
const refuseUnrunnableForCaller = (image: WorkspaceImage) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const found = yield* (yield* OrganizationMembersRepo).activeMembership(signInOf(caller));
    if (found !== null) yield* refuseUnrunnableEnvironment(found.organization.id, image);
  });

export const SettingsHandlers = HttpApiBuilder.group(MendApi, "settings", (handlers) =>
  handlers
    .handle("get", () =>
      Effect.gen(function* () {
        const settings = yield* SettingsRepo;
        return yield* settings.get();
      }),
    )
    .handle("scanHostEnvironment", () =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        const hostEnvironment = yield* HostEnvironment;
        return yield* hostEnvironment.scan();
      }),
    )
    .handle("set", ({ payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        const settings = yield* SettingsRepo;
        const current = yield* settings.get();
        if (workspaceImagesEqual(current.workspaceImage, payload.workspaceImage)) {
          return yield* settings.modify(
            (latest) => new MendSettings({ ...payload, workspaceImage: latest.workspaceImage }),
          );
        }

        yield* refuseUnrunnableForCaller(payload.workspaceImage);
        const result = yield* saveResolvedWorkspaceEnvironment(
          payload.workspaceImage,
          (_latest, workspaceImage) => new MendSettings({ ...payload, workspaceImage }),
        );
        if (!result.saved) {
          return yield* new SettingsFailure({
            message: unresolvedPackagesMessage(payload.workspaceImage, result.resolutions),
          });
        }
        return result.settings;
      }),
    )
    .handle("setWorkspaceEnvironment", ({ payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        yield* refuseUnrunnableForCaller(payload);
        return yield* saveResolvedWorkspaceEnvironment(
          payload,
          (latest, workspaceImage) => new MendSettings({ ...latest, workspaceImage }),
        );
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "settings">>(),
  Layer.satisfiesErrorType<never>(),
);

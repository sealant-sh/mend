import { MendApi, NotFound, StoreFailure } from "@mend/api-contracts";
import { ProjectsRepo, ProjectServiceRecipesRepo } from "@mend/db";
import { RECIPE_NAME } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { reservedPortRefusalFor } from "../organization-settings.ts";

export const ProjectRecipesHandlers = HttpApiBuilder.group(MendApi, "projectRecipes", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return yield* recipes.listForProject(params.id);
      }),
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        const project = yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        if (!RECIPE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable Service name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        if (payload.port < 1 || payload.port > 65535) {
          return yield* new StoreFailure({ message: `Port out of range: ${payload.port}` });
        }
        const reserved = yield* reservedPortRefusalFor(project.organizationId, payload.port);
        if (reserved !== null) return yield* new StoreFailure({ message: reserved });
        const command = payload.command?.trim();
        const protocol = payload.protocol ?? "tcp";
        const browserScheme = payload.browserScheme ?? null;
        if (protocol === "udp" && browserScheme !== null) {
          return yield* new StoreFailure({
            message: "UDP Services cannot declare an HTTP or HTTPS browser scheme.",
          });
        }
        return yield* recipes
          .create({
            projectId: params.id,
            name: payload.name,
            command: command === undefined || command === "" ? null : command,
            port: payload.port,
            protocol,
            browserScheme,
          })
          .pipe(
            Effect.catchTag("RecipeNameTakenError", () =>
              Effect.fail(
                new StoreFailure({ message: `Already declared on this project: ${payload.name}` }),
              ),
            ),
          );
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* recipes.remove(params.id, params.name);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectRecipes">>(),
  Layer.satisfiesErrorType<never>(),
);

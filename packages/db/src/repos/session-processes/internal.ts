import { ServiceDependency } from "@mend/domain/workbench";
import { AgentWait, RecipeEnv, RecipeReady, RepoRelativePath } from "@mend/domain/workbench";
import { Schema } from "effect";

export const decodeLaunch = Schema.decodeUnknownOption(
  Schema.Struct({
    cwd: Schema.NullOr(RepoRelativePath),
    env: Schema.NullOr(RecipeEnv),
    ready: RecipeReady,
    depends: Schema.NullOr(Schema.Array(ServiceDependency)),
  }),
);

export const encodeWaiting = Schema.encodeSync(AgentWait);

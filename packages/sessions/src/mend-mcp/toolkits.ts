import type { UsersRepo } from "@mend/db";
import { Layer } from "effect";

import type { AccessPolicies } from "../access-policy.ts";
import type { ExecutorCallRelay } from "../executor/call-relay.ts";
import type { Screens } from "../screen/screens.ts";
import { ExecutorToolsLayer } from "./executor-tools.ts";
import type { FeatureCatalogues } from "./feature-catalogues.ts";
import type { FeatureInterviews } from "./feature-interviews.ts";
import { type FeatureMapMcp, FeatureMapToolsLayer } from "./feature-map-tools.ts";
import { HtmlRenderToolkitLayer } from "./html-render.ts";
import type { ProofCaptures } from "./proof-captures.ts";
import { ProofToolsLayer } from "./proof-tools.ts";
import { ScreenToolsElsewhereLayer, ScreenToolsLayer } from "./screen-tools.ts";
import type { SessionPages } from "./session-pages.ts";

export const MEND_TOOLKITS: Layer.Layer<
  never,
  never,
  | SessionPages
  | Screens
  | UsersRepo
  | ProofCaptures
  | ExecutorCallRelay
  | AccessPolicies
  | FeatureMapMcp
  | FeatureInterviews
  | FeatureCatalogues
> = Layer.mergeAll(
  HtmlRenderToolkitLayer,
  ScreenToolsLayer,
  ProofToolsLayer,
  ExecutorToolsLayer,
  FeatureMapToolsLayer,
);

/** A process that builds no `Screens`: its screen tools say where screens are driven. */
export const MEND_TOOLKITS_WITHOUT_SCREENS: Layer.Layer<
  never,
  never,
  | SessionPages
  | ExecutorCallRelay
  | AccessPolicies
  | FeatureMapMcp
  | FeatureInterviews
  | FeatureCatalogues
> = Layer.mergeAll(
  HtmlRenderToolkitLayer,
  ScreenToolsElsewhereLayer,
  ExecutorToolsLayer,
  FeatureMapToolsLayer,
);

export type MendMcpServices = Layer.Services<typeof MEND_TOOLKITS>;

import { type Crypto, Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { PreviewControlsRepo } from "./preview-controls.ts";
import { PreviewTailnetPortsRepo } from "./preview-tailnet-ports.ts";
import { PreviewsRepo } from "./previews.ts";

export * from "./previews.ts";
export * from "./preview-controls.ts";
export * from "./preview-tailnet-ports.ts";

/** Every preview repository over one database: identities, controls and activity, and tailnet ports. */
export const PreviewReposLayer: Layer.Layer<
  PreviewsRepo | PreviewControlsRepo | PreviewTailnetPortsRepo,
  never,
  MendDB | Crypto.Crypto
> = Layer.mergeAll(PreviewsRepo.layer, PreviewControlsRepo.layer, PreviewTailnetPortsRepo.layer);

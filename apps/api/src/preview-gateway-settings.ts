import * as Context from "effect/Context";

export interface PreviewGatewayLimits {
  readonly perPreview: number;
  readonly gateway: number;
  readonly forwards: number;
  readonly admitting: number;
  readonly waiting: number;
}

export type PreviewBodyCap =
  | { readonly _tag: "Unlimited" }
  | { readonly _tag: "Capped"; readonly bytes: number };

export interface PreviewGatewaySettings {
  readonly bind: string;
  readonly port: number;
  readonly idleMs: number;
  readonly startHoldMs: number;
  readonly bodyCap: PreviewBodyCap;
  readonly limits: PreviewGatewayLimits;
  readonly queueWaitMs: number;
  readonly trustedProxies: ReadonlyArray<string>;
  /** The policy on every answer, naming who may frame a preview (`previewFrameAncestors`). */
  readonly frameAncestors: string;
}

/**
 * This process's preview gateway settings: the deployment's (`MEND_PREVIEW_*`, `PreviewSetup`)
 * with the trusted proxies and the frame policy beside them. The root provides them with
 * `Layer.succeed` once it has read them.
 */
export class PreviewGatewayOptions extends Context.Service<
  PreviewGatewayOptions,
  PreviewGatewaySettings
>()("@mend/api-server/PreviewGatewayOptions") {}

export const PREVIEW_GATEWAY_DEFAULTS = {
  idleMs: 1_800_000,
  startHoldMs: 180_000,
  bodyCap: { _tag: "Unlimited" },
  limits: { perPreview: 64, gateway: 256, forwards: 128, admitting: 256, waiting: 2_048 },
  queueWaitMs: 30_000,
} as const satisfies Omit<
  PreviewGatewaySettings,
  "bind" | "port" | "trustedProxies" | "frameAncestors"
>;

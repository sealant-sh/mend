import { SessionEmbedId, SessionId } from "@mend/domain";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware, BudgetExceeded } from "./common.ts";
import { OrganizationView } from "./organization.ts";
import { RemovalInProgress } from "./workbench-views.ts";

/**
 * A session page another tool frames (docs/adr/0031). A credential that can see the session mints
 * a link for one frame origin; the page trades the link's one-use secret for a grant it holds in
 * memory, which acts as that credential narrowed to the session.
 */

/** Which tool asked, for the audit log. Anything else reads `other`. */
export const EmbedClient = Schema.Literals(["bb", "paseo", "pi", "zed", "other"]);
export type EmbedClient = typeof EmbedClient.Type;

export class EmbedLinkRequest extends Schema.Class<EmbedLinkRequest>("EmbedLinkRequest")({
  /** The exact origin of the page that holds the frame: `http(s)://host[:port]`, nothing else. */
  frameOrigin: Schema.String,
  client: Schema.optional(EmbedClient),
}) {}

export class EmbedLink extends Schema.Class<EmbedLink>("EmbedLink")({
  /** `<APP_URL>/embed/<id>#<secret>`. Shown once; it works once, within a minute. */
  url: Schema.String,
  expiresAt: Schema.Date,
}) {}

/** The frame origin is not exactly an `http:` or `https:` origin, or is one of Mend's own. */
export class EmbedFrameOriginRefused extends Schema.TaggedError<EmbedFrameOriginRefused>()(
  "EmbedFrameOriginRefused",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class EmbedFrame extends Schema.Class<EmbedFrame>("EmbedFrame")({
  frameOrigin: Schema.String,
}) {}

export class EmbedRedeemRequest extends Schema.Class<EmbedRedeemRequest>("EmbedRedeemRequest")({
  embedId: SessionEmbedId,
  /** The `mel_` secret from the link's fragment. Sent only in this body. */
  link: Schema.String,
}) {}

export class EmbedGrant extends Schema.Class<EmbedGrant>("EmbedGrant")({
  /** The `meg_` grant. Kept in the page's memory and sent only as `Authorization: Bearer`. */
  grant: Schema.String,
  expiresAt: Schema.Date,
  sessionId: SessionId,
  frameOrigin: Schema.String,
  /** The session's project, by name, for the page's one-line header. */
  projectName: Schema.String,
  /**
   * The minting credential's organization view, as `GET /organization` answers it: who the page
   * acts for, read once here so the grant never needs that endpoint.
   */
  viewer: OrganizationView,
}) {}

/** Unknown, used, expired, or its credential ended. One answer for all of them. */
export class EmbedLinkRefused extends Schema.TaggedError<EmbedLinkRefused>()(
  "EmbedLinkRefused",
  {},
  { httpApiStatus: 401 },
) {}

export const sessionEmbedsGroup = HttpApiGroup.make("sessionEmbeds")
  .add(
    HttpApiEndpoint.post("mint", "/sessions/:id/embed-links", {
      params: { id: SessionId },
      payload: EmbedLinkRequest,
      success: EmbedLink,
      error: [NotFound, EmbedFrameOriginRefused, BudgetExceeded, RemovalInProgress],
    }),
  )
  .middleware(AuthMiddleware);

/**
 * Unauthenticated by construction: the secret is the credential, spent by the trade. `frame`
 * names a live row's frame origin and nothing else, for the web front's `frame-ancestors` and the
 * page's own check before it redeems.
 */
export const sessionEmbedExchangeGroup = HttpApiGroup.make("sessionEmbedExchange")
  .add(
    HttpApiEndpoint.get("frame", "/embed-links/:embedId", {
      params: { embedId: SessionEmbedId },
      success: EmbedFrame,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("redeem", "/embed-links/redeem", {
      payload: EmbedRedeemRequest,
      success: EmbedGrant,
      error: [EmbedLinkRefused, BudgetExceeded],
    }),
  );

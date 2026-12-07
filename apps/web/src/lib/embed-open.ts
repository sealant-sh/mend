import { EmbedFrame, EmbedGrant } from "@mend/api-contracts";
import { Option, Schema } from "effect";

/**
 * How the embed page opens (docs/adr/0031): only inside a frame, only with a link, only when the
 * frame's parent is the origin the link was minted for, and the link's secret is traded once for
 * the grant. Every way it does not open reads the same to the page, so a guess learns nothing.
 */
export type Opened =
  | { readonly kind: "not-framed" }
  /**
   * The link is bound to a plain-http origin and this browser does not name the page that holds
   * the frame: CSP lets `frame-ancestors http://host` admit `https://host` too, so nothing else can
   * say the parent is the one the link was minted for. The link is not traded.
   */
  | { readonly kind: "unverified" }
  /**
   * No link, or a refused one. `frameOrigin` is the origin the row names when it is still live
   * (a reload of a frame whose link was already traded: the address no longer holds the secret),
   * so the page can tell that tool its view ended.
   */
  | { readonly kind: "no-link"; readonly frameOrigin: string | null }
  | { readonly kind: "refused"; readonly frameOrigin: string | null }
  | { readonly kind: "ready"; readonly grant: EmbedGrant };

const decodeFrame = Schema.decodeUnknownOption(Schema.toCodecJson(EmbedFrame));
const decodeGrant = Schema.decodeUnknownOption(Schema.toCodecJson(EmbedGrant));

const REFUSED: Opened = { kind: "refused", frameOrigin: null };

/** The JSON body of an answer, or null when it is not JSON. */
const bodyOf = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

export const openEmbed = async (input: {
  readonly embedId: string;
  /** The `mel_` secret the head script took from the fragment; null when there was none. */
  readonly link: string | null;
  /** Whether the page is inside a frame at all. */
  readonly framed: boolean;
  /**
   * The origin of the page that frames this one, where the browser tells it
   * (`location.ancestorOrigins`: Chromium, Electron, Safari); undefined where it cannot (Firefox).
   * Then the frame-ancestors header alone holds an https origin, and an http one is refused.
   */
  readonly ancestor: string | undefined;
  readonly fetch: typeof globalThis.fetch;
}): Promise<Opened> => {
  if (!input.framed) return { kind: "not-framed" };
  const frameAnswer = await input.fetch(`/api/embed-links/${encodeURIComponent(input.embedId)}`, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  const frame = frameAnswer.ok ? decodeFrame(await bodyOf(frameAnswer)) : Option.none();
  // A second line behind the header: a parent this link was not minted for gets nothing, and
  // hears nothing.
  const frameOrigin = Option.match(frame, {
    onNone: () => null,
    onSome: ({ frameOrigin: origin }) =>
      input.ancestor === undefined || input.ancestor === origin ? origin : null,
  });
  // A link bound to plain http trades only when the browser names the parent, exactly: the header
  // alone would also admit the https page of the same host (docs/adr/0031). Nothing the parent
  // says about itself counts; the page listens to no messages.
  if (frameOrigin?.startsWith("http:") === true && input.ancestor === undefined)
    return { kind: "unverified" };
  if (input.link === null) return { kind: "no-link", frameOrigin };
  if (frameOrigin === null) return REFUSED;
  const traded = await input.fetch("/api/embed-links/redeem", {
    method: "POST",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ embedId: input.embedId, link: input.link }),
  });
  const known: Opened = { kind: "refused", frameOrigin };
  if (!traded.ok) return known;
  const grant = decodeGrant(await bodyOf(traded));
  return Option.isNone(grant) ? known : { kind: "ready", grant: grant.value };
};

/** The origin of this page's parent, where the browser tells it; undefined where it cannot. */
export const ancestorOrigin = (location: Location): string | undefined => {
  if (!("ancestorOrigins" in location)) return undefined;
  const origins: unknown = location.ancestorOrigins;
  if (typeof origins !== "object" || origins === null || !("item" in origins)) return undefined;
  const { item } = origins;
  if (typeof item !== "function") return undefined;
  const first: unknown = item.call(origins, 0);
  return typeof first === "string" ? first : undefined;
};

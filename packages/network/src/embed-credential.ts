/**
 * An embed grant's credential on the wire (docs/adr/0031). Every tier that can read the person's
 * cookie decides "this request is an embed's" with `isEmbedAttempt`, and from then on neither
 * sends, forwards nor reads the cookie. Only `embedGrantOf` reads a grant to resolve it, and it is
 * strict: an attempt it refuses answers 401, never the cookie's identity.
 */

export const EMBED_GRANT_PREFIX = "meg_";
export const EMBED_LINK_PREFIX = "mel_";

/**
 * Generous by design: a token that starts `meg_` in any case, at the start of the value, after
 * whitespace or a comma (a joined second header), or after `bearer` with or without whitespace of
 * any kind. Nothing a person's own credential carries matches: an access key's secret follows an
 * underscore, a session token is not a word that starts `meg_`.
 */
const ATTEMPT = /(?:^|[\s,]|bearer)meg_/i;

/** The one strict shape: `Bearer meg_` and 32 bytes of base64url, one space, nothing else. */
const GRANT = /^bearer (meg_[A-Za-z0-9_-]{43})$/i;

type HeaderValue = string | ReadonlyArray<string> | null | undefined;

const valuesOf = (value: HeaderValue): ReadonlyArray<string> =>
  value === null || value === undefined ? [] : typeof value === "string" ? [value] : value;

/** Whether an `Authorization` value is an attempt at an embed grant, valid or not. */
export const isEmbedAttempt = (authorization: HeaderValue): boolean =>
  valuesOf(authorization).some((value) => ATTEMPT.test(value));

/** The grant a well-formed embed `Authorization` value carries, else null. */
export const embedGrantOf = (authorization: HeaderValue): string | null => {
  const values = valuesOf(authorization);
  if (values.length !== 1) return null;
  return GRANT.exec(values[0] ?? "")?.[1] ?? null;
};

/** The `Authorization` of a Fetch `Headers` or of a Node or Effect header record. */
export const authorizationOf = (
  headers: Headers | Readonly<Record<string, HeaderValue>>,
): HeaderValue =>
  headers instanceof Headers ? headers.get("authorization") : headers["authorization"];

/** Whether a request is an embed's: its `Authorization` attempts a grant. */
export const embedAttempted = (headers: Headers | Readonly<Record<string, HeaderValue>>): boolean =>
  isEmbedAttempt(authorizationOf(headers));

/**
 * Whether a request's raw header list names `Authorization` more than once. Node keeps the first
 * and drops the rest before anything reads `headers`, so a second one could hide an embed attempt
 * behind another credential, or the other way round. Both of Mend's Node listeners refuse such a
 * request before anything reads its credentials (docs/adr/0031).
 */
export const repeatsAuthorization = (rawHeaders: ReadonlyArray<string>): boolean => {
  let seen = 0;
  for (let index = 0; index < rawHeaders.length; index += 2)
    if (rawHeaders[index]?.toLowerCase() === "authorization") seen += 1;
  return seen > 1;
};

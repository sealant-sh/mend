/**
 * What Mend sends when someone connects a provider, and nothing more
 * (docs/adr/0005-claude-credentials-and-a-grant-of-mends-own.md).
 *
 * Claude Code writes one document that holds two unrelated things: `claudeAiOauth`, the grant for
 * Claude itself, and `mcpOAuth`, refresh tokens for whichever MCP servers the person authorized on
 * that machine — Figma, Atlassian, Linear. Only the first is Mend's business. The second belongs to
 * the laptop that authorized those servers, and a workspace has no use for it.
 *
 * So a Claude credential is narrowed to its `claudeAiOauth` section before it leaves the machine,
 * and again on the way through Mend's API, because a hand-rolled client is a client too.
 *
 * pi's and opencode's `auth.json` are the same kind of file: one entry per provider the person signed
 * in to, the ChatGPT login among them. Only that entry is the connected account (`openai-codex` for
 * pi, `openai` for opencode); the rest stays on the machine, as sealant's `agentAuthJsonForUpload`
 * narrows it. Anything else — a `setup-token`, a Codex `auth.json`, a GitHub token — travels as the
 * provider's CLI wrote it.
 */

import { Predicate } from "effect";

/** The providers a person can connect. */
export type CredentialProvider = "claude" | "codex" | "github" | "antigravity" | "pi" | "opencode";

/** The providers whose login is one entry of their own multi-provider `auth.json`. */
export type AgentAuthProvider = "pi" | "opencode";

/** The `auth.json` entry that holds each tool's ChatGPT login. */
export const AGENT_AUTH_KEYS: Readonly<Record<AgentAuthProvider, string>> = {
  pi: "openai-codex",
  opencode: "openai",
};

/** What narrowing did, so a caller can say it plainly instead of guessing. */
export type NarrowOutcome =
  /** A Claude, pi or opencode credential document; `dropped` names the sections left behind. */
  | { readonly kind: "narrowed"; readonly secret: string; readonly dropped: ReadonlyArray<string> }
  /** Not a document this knows how to narrow (a token, another provider): unchanged. */
  | { readonly kind: "unchanged"; readonly secret: string };

/** The one section of a Claude credential document Mend sends. */
export const CLAUDE_GRANT_SECTION = "claudeAiOauth";

/**
 * Narrow a credential to what Mend sends. Never throws, and never widens: a payload it cannot
 * parse, or one without a `claudeAiOauth` section, comes back untouched, because guessing at a
 * credential's shape is how a person's `setup-token` gets mangled.
 */
export const narrowCredential = (provider: CredentialProvider, secret: string): NarrowOutcome => {
  if (provider === "pi" || provider === "opencode") return narrowAgentAuth(provider, secret);
  if (provider !== "claude") return { kind: "unchanged", secret };
  const parsed = parseDocument(secret);
  if (parsed === null) return { kind: "unchanged", secret };
  const grant = parsed[CLAUDE_GRANT_SECTION];
  if (grant === undefined) return { kind: "unchanged", secret };
  const dropped = Object.keys(parsed)
    .filter((key) => key !== CLAUDE_GRANT_SECTION)
    .toSorted();
  return {
    kind: "narrowed",
    // Two spaces and a trailing newline: the shape Claude Code writes, so a round trip through
    // Mend leaves a file a person can still read.
    secret: `${JSON.stringify({ [CLAUDE_GRANT_SECTION]: grant }, null, 2)}\n`,
    dropped,
  };
};

/** The fields of an `auth.json` OAuth entry sealant reads; any other field stays here. */
const AGENT_AUTH_FIELDS = ["type", "access", "refresh", "expires", "accountId"] as const;

/**
 * pi's or opencode's `auth.json` narrowed to its ChatGPT entry, and that entry to the fields sealant
 * reads. A file without the entry comes back untouched, and sealant refuses it in its own words.
 */
const narrowAgentAuth = (provider: AgentAuthProvider, secret: string): NarrowOutcome => {
  const parsed = parseDocument(secret);
  const key = AGENT_AUTH_KEYS[provider];
  const entry = parsed?.[key];
  if (parsed === null || !Predicate.isObject(entry)) return { kind: "unchanged", secret };
  const kept: Record<string, unknown> = {};
  for (const field of AGENT_AUTH_FIELDS) if (entry[field] !== undefined) kept[field] = entry[field];
  return {
    kind: "narrowed",
    secret: `${JSON.stringify({ [key]: kept }, null, 2)}\n`,
    dropped: Object.keys(parsed)
      .filter((name) => name !== key)
      .toSorted(),
  };
};

/**
 * The refresh token of the ChatGPT login in pi's or opencode's `auth.json`, or null when the file
 * holds no such OAuth login (an API key entry, another provider only, malformed text).
 */
export const agentAuthRefreshToken = (
  provider: AgentAuthProvider,
  secret: string,
): string | null => {
  const entry = parseDocument(secret)?.[AGENT_AUTH_KEYS[provider]];
  if (!Predicate.isObject(entry) || entry["type"] !== "oauth") return null;
  const refresh = entry["refresh"];
  return typeof refresh === "string" && refresh.trim() !== "" ? refresh : null;
};

/** Whether two of pi's or opencode's `auth.json` files hold one ChatGPT login (ADR 0005). */
export const sameAgentLogin = (
  provider: AgentAuthProvider,
  left: string,
  right: string,
): boolean => {
  const a = agentAuthRefreshToken(provider, left);
  return a !== null && a === agentAuthRefreshToken(provider, right);
};

/** A JSON object, or null for anything else — a bare token, an array, a number, malformed text. */
const parseDocument = (secret: string): Record<string, unknown> | null => {
  const trimmed = secret.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return Predicate.isObject(value) ? value : null;
  } catch {
    return null;
  }
};

/** What a Claude grant says about itself, for a person to read. Never the tokens. */
export interface ClaudeGrantFacts {
  readonly accessExpiresAt: Date | null;
  readonly refreshExpiresAt: Date | null;
  readonly subscriptionType: string | null;
  /** Whether the document carries a refresh token at all; a cleared grant does not. */
  readonly hasRefreshToken: boolean;
}

/**
 * Read the facts a Claude credential document states. A `setup-token` or an unparseable payload
 * answers null: Mend then reports what it observed, which is nothing.
 */
export const claudeGrantFacts = (secret: string): ClaudeGrantFacts | null => {
  const parsed = parseDocument(secret);
  const grant = parsed?.[CLAUDE_GRANT_SECTION];
  if (typeof grant !== "object" || grant === null) return null;
  const record: Record<string, unknown> = { ...grant };
  const refreshToken = record["refreshToken"];
  return {
    accessExpiresAt: asDate(record["expiresAt"]),
    refreshExpiresAt: asDate(record["refreshTokenExpiresAt"]),
    subscriptionType:
      typeof record["subscriptionType"] === "string" ? record["subscriptionType"] : null,
    hasRefreshToken: typeof refreshToken === "string" && refreshToken !== "",
  };
};

/** Milliseconds since the epoch, as Claude Code writes them; anything else is unknown. */
const asDate = (value: unknown): Date | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * Whether two credential documents carry the same grant, compared by refresh token. Mend asks this
 * before it connects a credential: two copies of one grant race on refresh, and the copy that
 * refreshes second is logged out (ADR 0005).
 */
export const sameGrant = (left: string, right: string): boolean => {
  const token = (secret: string): string | null => {
    const grant = parseDocument(secret)?.[CLAUDE_GRANT_SECTION];
    if (!Predicate.isObject(grant)) return null;
    const value = grant["refreshToken"];
    return typeof value === "string" && value !== "" ? value : null;
  };
  const a = token(left);
  const b = token(right);
  return a !== null && b !== null && a === b;
};

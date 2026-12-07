import type { EmbedScope } from "@mend/db";
import * as Context from "effect/Context";

/**
 * The embed grant the running request was made with (docs/adr/0031), or null. The authentication
 * middleware provides it beside `CurrentUser`, whose credential is the sign-in, device or access
 * key that minted the grant, so every rule of that credential still applies; `ProjectAccess` reads
 * this to refuse, as missing, every row outside the grant's one session and its worktree.
 */
export const CurrentEmbed = Context.Reference<EmbedScope | null>(
  "@mend/api-server/embed-scope/CurrentEmbed",
  { defaultValue: () => null },
);

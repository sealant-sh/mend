import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * What `mend acp status --json` prints in its envelope's `data`. It mirrors `AcpStatus` in
 * `@mend/acp` (packages/acp/src/status.ts), field for field; `status.contract.test.ts` checks the
 * two agree, so a change on either side that the other cannot read fails a test.
 */

const sessionStatus = z.enum([
  "starting",
  "running",
  "waiting",
  "idle",
  "stopping",
  "completed",
  "failed",
  "stopped",
]);
export type SessionStatus = z.infer<typeof sessionStatus>;

const askKind = z.enum(["question", "command", "edit", "tool", "decision"]);
export type AskKind = z.infer<typeof askKind>;

const activityKind = z.enum([
  "command",
  "edit",
  "search",
  "tool",
  "thinking",
  "writing",
  "planning",
  "task",
]);
export type ActivityKind = z.infer<typeof activityKind>;

export const statusSession = z.object({
  id: z.string(),
  title: z.string(),
  harness: z.string(),
  status: sessionStatus,
  ask: z.object({ kind: askKind, subject: z.string().nullable() }).nullable(),
  failure: z.string().nullable(),
  activity: z.object({ kind: activityKind, subject: z.string().nullable() }).nullable(),
  turnOpen: z.boolean(),
});

export const statusChange = z.object({
  files: z.number().int().nullable(),
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  openComments: z.number().int(),
});

export const statusPreview = z.object({
  name: z.string(),
  state: z.string().nullable(),
  url: z.string().nullable(),
});

export const statusService = z.object({
  name: z.string(),
  state: z.string(),
  url: z.string().nullable(),
  reach: z.enum(["link", "tunnel", "none"]),
  connect: z.string().nullable(),
});

export const statusLinks = z.object({
  session: z.string(),
  review: z.string().nullable(),
});

export const statusAttached = z.object({
  state: z.literal("attached"),
  acpSessionId: z.string(),
  server: z.string(),
  session: statusSession,
  change: statusChange.nullable(),
  previews: z.array(statusPreview),
  previewsUnprepared: z.string().nullable(),
  services: z.array(statusService),
  links: statusLinks,
  linksReach: z.enum(["anywhere", "this-machine"]),
});
export type StatusAttached = z.infer<typeof statusAttached>;

export const statusNoSession = z.object({
  state: z.literal("no-session"),
  acpSessionId: z.string().nullable(),
});

export const statusGone = z.object({
  state: z.literal("gone"),
  acpSessionId: z.string(),
  sessionId: z.string(),
});

export const acpStatus = z.discriminatedUnion("state", [
  statusAttached,
  statusNoSession,
  statusGone,
]);
export type AcpStatus = z.infer<typeof acpStatus>;

/** The `error.code`s `mend acp status` fails with that the panel words on its own. */
export const acpStatusErrorCode = z.enum([
  "signed_out",
  "other_server",
  "unreachable",
  "refused",
  "registry",
]);

/**
 * What the plugin's server answers the panel: Mend's status, or why it has none. A failure is an
 * answer, not a thrown error, so the panel can keep the last status it read beside it.
 */
export const panelAnswer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), status: acpStatus }),
  /** The agent is not one this plugin's provider runs. */
  z.object({ kind: z.literal("not-mend") }),
  /** No `mend` on the daemon machine's PATH. */
  z.object({ kind: z.literal("no-cli") }),
  /** `mend acp status` refused or failed; `code` is its error code when it gave one. */
  z.object({
    kind: z.literal("failed"),
    code: z.string().nullable(),
    message: z.string(),
  }),
]);
export type PanelAnswer = z.infer<typeof panelAnswer>;

export const mendStatusRpc = defineRpc({
  name: "mend.status",
  input: z.object({ agentId: z.string().min(1) }),
  output: panelAnswer,
});

/**
 * The calls between the plugin's three parts: the tab (in bb's page) asks the plugin's server,
 * which asks the plugin's host entry on the machine where the thread's agent runs, which asks the
 * `mend` CLI there.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const threadId = z.string().min(1).max(200);

/** An http(s) origin, exactly as `location.origin` prints it: no path, no credentials. */
const frameOrigin = z
  .string()
  .max(300)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
    } catch {
      return false;
    }
  }, "an http(s) origin");

const trouble = [
  z.object({ _tag: z.literal("MendMissing") }).strict(),
  z.object({ _tag: z.literal("SignedOut") }).strict(),
  z.object({ _tag: z.literal("Failed"), message: z.string() }).strict(),
] as const;

/** The thread runs on no machine the plugin can reach (it has no environment yet). */
const noMachine = z.object({ _tag: z.literal("NoMachine") }).strict();
const noSession = z.object({ _tag: z.literal("NoSession") }).strict();

export const embedOutcome = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("Link"), url: z.string(), expiresAt: z.string() }).strict(),
  noSession,
  z.object({ _tag: z.literal("OtherServer") }).strict(),
  ...trouble,
]);

export const sessionOutcome = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("Session"), sessionUrl: z.string(), mendOrigin: z.string() }).strict(),
  noSession,
  ...trouble,
]);

/** What the tab hears back: what the host said, or that no machine runs the thread. */
export const embedAnswer = z.discriminatedUnion("_tag", [...embedOutcome.options, noMachine]);
export const sessionAnswer = z.discriminatedUnion("_tag", [...sessionOutcome.options, noMachine]);
export type EmbedAnswer = z.infer<typeof embedAnswer>;
export type SessionAnswer = z.infer<typeof sessionAnswer>;

const embedInput = z.object({ threadId, frameOrigin }).strict();
const sessionInput = z.object({ threadId }).strict();

/** Server -> host: run the CLI where the agent runs. */
export const mendHostContract = defineRpcContract({
  embedLink: { input: embedInput, output: embedOutcome },
  sessionPage: { input: sessionInput, output: sessionOutcome },
});

/** Tab -> server. The server adds `NoMachine` when the thread has no environment. */
export const mendRpcContract = defineRpcContract({
  embedLink: {
    experimental_description:
      "A one-use link that opens this thread's Mend session in a frame on the given origin.",
    input: embedInput,
    output: embedAnswer,
  },
  sessionPage: {
    experimental_description: "The page of this thread's Mend session in Mend's web app.",
    input: sessionInput,
    output: sessionAnswer,
  },
});

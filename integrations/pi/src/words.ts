/** What pi shows a person about Mend: one line each, saying what to do next. */
import type { Trouble } from "./session.ts";

export const SIGNED_OUT =
  "Mend: not signed in. Run `mend login` in a terminal, then send your message again.";
export const MEND_MISSING =
  "Mend: the mend CLI is not on pi's PATH. Install it with `npm install -g @sealant/mend`, run `mend login`, then restart pi.";

export const troubleLine = (trouble: Trouble): string => {
  switch (trouble._tag) {
    case "SignedOut":
      return SIGNED_OUT;
    case "MendMissing":
      return MEND_MISSING;
    case "Unreachable":
      return `Mend: mend acp stopped${trouble.detail === "" ? "" : ` (${trouble.detail})`}. Check that the Mend server is up (\`mend doctor\`), then send your message again.`;
    case "Refused":
      return `Mend: ${trouble.message}`;
    case "Stopped":
      return "Stopped before the message reached Mend.";
  }
};

/** A request pi made that is not the person's message: it never reaches Mend. */
export const STRAY =
  "Mend answers only what you type here; this request (a summary, or another extension's call) was not sent to the session. Pick another model with /model for it.";

/** Tool results of a turn pi stopped following, after a restart while it ran. */
export const STALE =
  "This Mend turn is no longer followed here: pi restarted while it ran. It goes on in Mend; send a message to carry on, or /mend open to watch it.";

export const WHERE_THE_CHANGE_IS =
  "Mend: the session's edits are in its workspace, not in this folder. /mend pull fetches the change as a branch, /mend open shows it in Mend, /mend copy on copies the files here.";

export const APPROVAL_HINT = "Esc declines this one; the turn goes on.";

export const QUEUED = "Mend · your message is queued: it goes as its own turn when this one ends";

export const HELP = [
  "/mend status            the session's state, change, previews and services",
  "/mend open              open the session in the browser",
  "/mend pull              fetch the session's change into this checkout as a branch (mend pull)",
  "/mend stop              stop the running turn (Esc does too; quitting pi never does)",
  "/mend login             how to sign in (pi-mend never handles a token)",
  "/mend agent [name]      the agent a new Mend session runs",
  "/mend approvals ask|bypass   whether the agent asks before it acts",
  "/mend copy on|off       copy the session's files into this folder (next mend acp start)",
].join("\n");

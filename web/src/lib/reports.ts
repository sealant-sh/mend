import type { Failure } from "#/api/client.ts";
import type { OperatorReports } from "#/api/generated.ts";

import { failureWords, type Words } from "./words.ts";

/**
 * The words of the server's error reports (docs/blood-error-reporting.md): the operator's section
 * on Settings → Server, its dialog, and the line everyone else reads on Machines. Pure, so each
 * state's words are tested here; the pages only lay them out.
 */

/** The command a machine's owner runs to keep it from sending any report. */
export const NO_REPORTS_COMMAND = "mend node install -- --no-error-reports";

/** The commands and names the words hold, which a page sets in mono. */
export const CODED: ReadonlyArray<string> = [NO_REPORTS_COMMAND, "--sentry-dsn-file FILE", "SENTRY_DSN"];

/** `text` cut into its plain runs and the `CODED` words in it, in order. */
export const codedParts = (text: string): ReadonlyArray<{ readonly text: string; readonly code: boolean }> => {
  const out: Array<{ text: string; code: boolean }> = [];
  let rest = text;
  while (rest !== "") {
    let at = -1;
    let word = "";
    for (const c of CODED) {
      const i = rest.indexOf(c);
      if (i >= 0 && (at < 0 || i < at)) {
        at = i;
        word = c;
      }
    }
    if (at < 0) {
      out.push({ text: rest, code: false });
      break;
    }
    if (at > 0) out.push({ text: rest.slice(0, at), code: false });
    out.push({ text: word, code: true });
    rest = rest.slice(at + word.length);
  }
  return out;
};

export const SECTION_DESCRIPTION = "When this server or one of its machines hits an error, it can send a report of it to a Sentry. Reports are off until you turn them on.";

/** Where reports go, as the destination words say it: `own` with its Sentry's host, or `makers`. */
export const destination = (to: string, host: string): string =>
  to === "makers" ? "the people who make Mend, so they can find and fix what goes wrong" : host === "" ? "your own Sentry" : `your Sentry at ${host}`;

/** A time `secs` ago, in words: "just now", "5 minutes ago", "2 hours ago", "3 days ago". */
export const ago = (secs: number): string => {
  if (secs < 60) return "just now";
  const minutes = Math.floor(secs / 60);
  if (minutes < 60) return minutes === 1 ? "a minute ago" : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours === 1 ? "an hour ago" : `${hours} hours ago`;
  return `${Math.floor(hours / 24)} days ago`;
};

const NO_SENTRY_HOW = "To use your own, start the server with SENTRY_DSN set to its DSN, or with --sentry-dsn-file FILE.";

/** What the section's state row says, and the one thing it lets the operator do. */
export interface ReportsState {
  readonly label: string;
  readonly detail: string;
  /** `on` opens the dialog, `off` turns them off at once, `null` offers nothing. */
  readonly action: "on" | "off" | null;
  /** The saved setting is still a yes, for a destination the server no longer finds: offer to
   * take it back ("Keep them off"), so it cannot turn reports on again when that one is back. */
  readonly keepOff?: boolean;
}

const who = (v: OperatorReports): string => (v.changed_by === undefined || v.changed_by === "" ? "Someone" : v.changed_by);
const when = (v: OperatorReports): string => ((v.changed_secs ?? -1) < 0 ? "" : ` ${ago(v.changed_secs ?? 0)}`);

/** The state row's words for the operator's view `v`. */
export const reportsState = (v: OperatorReports): ReportsState => {
  const found = destination(v.found, v.host ?? "");
  if (v.to !== "off") {
    return { label: "Error reports are on.", detail: `This server and its machines send a report of each error to ${destination(v.to, v.host ?? "")}. ${who(v)} turned them on${when(v)}.`, action: "off" };
  }
  const off = "Error reports are off.";
  switch (v.why_off) {
    case "none_found":
      return { label: off, detail: `This server has no Sentry to send them to. ${NO_SENTRY_HOW}`, action: null };
    case "switched_off":
      return { label: off, detail: `${who(v)} turned them off${when(v)}. If you turn them on again, this server and its machines send a report of each error to ${found}.`, action: "on" };
    case "changed_destination": {
      const agreed = agreedWords(v.agreed ?? "");
      if (v.found === "off") return { label: off, detail: `${who(v)} said yes to sending them to ${agreed}, but this server has no Sentry to send them to now. ${NO_SENTRY_HOW} Or keep them off, and the yes is taken back.`, action: null, keepOff: true };
      return { label: off, detail: `${who(v)} said yes to sending them to ${agreed}, but this server would now send them to ${found}. Turn them on again if that is where they should go, or keep them off, and the yes is taken back.`, action: "on", keepOff: true };
    }
    case "unread":
      return { label: off, detail: "The server couldn't read this setting when it started. Its log says why. Restart it to try again.", action: null };
    default:
      return { label: off, detail: `If you turn them on, this server and its machines send a report of each error to ${found}.`, action: "on" };
  }
};

/** What the operator reads in the dialog before turning reports on: its title and its lines. */
export const dialogWords = (v: OperatorReports): { readonly title: string; readonly lines: ReadonlyArray<string> } => {
  const makers = v.found === "makers";
  const lines = ["A report holds the kind of error, where in Mend it happened, the program and its version, and when.", "It never holds a message's words, a name, a repository, a path, a prompt, code or a secret."];
  if (makers) {
    lines.push("Reports to the people who make Mend also leave out ids, ports and process ids.");
    lines.push(`A machine's owner can say no for it with ${NO_REPORTS_COMMAND}.`);
  } else {
    lines.push("It also holds ids, such as the session's, that mean something only inside this server.");
  }
  lines.push("Sentry also sees the network address each report comes from.");
  const to = makers ? "the people who make Mend" : v.host === undefined || v.host === "" ? "your Sentry" : v.host;
  return { title: `Send error reports to ${to}?`, lines };
};

/** The last failure's code (`sentry:status_503`, `makers:connect`), in words, or "". */
export const failureOfCode = (code: string): string => {
  const what = code.slice(code.indexOf(":") + 1);
  if (what === "") return "";
  const status = /^status_(\d{3})$/.exec(what);
  if (status !== null) return `HTTP ${status[1]}`;
  switch (what) {
    case "connect":
      return "a connection that could not be made";
    case "tls":
      return "a TLS failure";
    case "broken":
      return "a connection that broke";
    case "no_name":
      return "a host name that could not be found";
    case "garbled":
      return "an answer that could not be read";
    default:
      return what.replaceAll("_", " ");
  }
};

/** The counts row, or `null` when nothing was sent, failed or withheld since the server started. */
export const countsLine = (v: OperatorReports): string | null => {
  const sent = v.sent ?? 0;
  const failed = v.failed ?? 0;
  const withheld = v.withheld ?? 0;
  if (sent + failed + withheld === 0) return null;
  const last = failureOfCode(v.last_failure ?? "");
  return `${sent} sent, ${failed} failed, ${withheld} not sent because reports were off.${last === "" ? "" : ` The last failure was ${last}.`}`;
};

/** The machines row, or `null` when every machine sends. */
export const machinesLine = (v: OperatorReports): string | null => {
  const names = v.nodes_without ?? [];
  if (names.length === 0) return null;
  return `${names.join(", ")}. Their owner said no for them, or they have no Sentry of their own named.`;
};

/** What everyone signed in reads, where they pair a machine, and the command to copy, if any. */
export const memberLine = (to: string): Words & { readonly command: string } => {
  if (to === "off") return { title: "Error reports are off.", detail: "", command: "" };
  const where = to === "makers" ? "the people who make Mend" : "its operator's Sentry";
  return { title: "Error reports are on.", detail: `This server sends a report of each error to ${where}. If you run a machine of your own here, you can keep it from sending any by running this on it:`, command: NO_REPORTS_COMMAND };
};

/** What the section says after turning reports off: one request may already be on its way. */
export const OFF_SAID = "Error reports are off. One already on its way may still arrive.";

/** Where a yes was for, as the words say it. */
export const agreedWords = (agreed: string): string => (agreed === "makers" ? "the people who make Mend" : "your own Sentry");

/** What the section says after "Keep them off": off, and the yes taken back. */
export const keptOffSaid = (agreed: string): string => `Error reports are off, and the yes to sending them to ${agreedWords(agreed)} is taken back.`;

/** The words for a refused change of the switch. */
export const reportsRefusal = (f: Failure): Words => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "changed":
        return { title: "The setting changed since you opened this page.", detail: "Look at it again, then choose." };
      case "no_sentry":
        return { title: "This server has no Sentry to send reports to.", detail: NO_SENTRY_HOW };
      case "not_in_effect":
        return { title: "The setting is saved, but the server hasn't put it in effect yet.", detail: "This page reads it again by itself." };
    }
  }
  return failureWords(f, "The change");
};

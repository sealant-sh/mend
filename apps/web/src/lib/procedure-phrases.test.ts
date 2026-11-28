import { LIBRARY_SPAN_NAMES, SPAN_NAMES } from "@mend/telemetry/span-names";
import { describe, expect, it } from "vitest";

import { PROCEDURE_PHRASES, procedureSpan, ROUTER_AREAS } from "./procedure-phrases.ts";

/** The verbs a phrase starts with: a new one is fine, as long as it is a verb. */
const VERBS = new Set(
  (
    "accept add adopt answer apply approve ask assign begin cancel check choose clear configure " +
    "confirm connect continue create decline delete deliver deny detect disconnect discard end " +
    "finish forget grant hand import interrupt issue land launch leave list load manage move open " +
    "paste post preview purge queue refresh remove rename replace reply request respond restart " +
    "restore resume revoke run save select set share start stop submit switch take test unlink " +
    "update upload use " +
    "wake withdraw"
  ).split(" "),
);

/** The actions' own names (lib/start-session.ts, lib/outbox.ts, lib/telemetry-sentry.ts). */
const ACTIONS = ["start session", "send message", "show first agent output"];

describe("a tRPC call's span in the browser", () => {
  it("reads as two to five lower-case words, a verb first, with no dots", () => {
    const badly = Object.entries(PROCEDURE_PHRASES).filter(
      ([, phrase]) => !/^[a-z]+(?: [a-z0-9]+){1,4}$/.test(phrase),
    );
    expect(badly).toEqual([]);
    const verbless = Object.values(PROCEDURE_PHRASES).filter(
      (phrase) => !VERBS.has(phrase.split(" ")[0] ?? ""),
    );
    expect(verbless).toEqual([]);
  });

  it("says something no other span says, in the browser or on Mend's server", () => {
    const phrases = [...Object.values(PROCEDURE_PHRASES), ...ACTIONS];
    const repeated = phrases.filter((phrase, at) => phrases.indexOf(phrase) !== at);
    expect(repeated).toEqual([]);
    // A call's span and the server's span for the work it asks for both show in one trace.
    const server = new Set(
      [...Object.values(SPAN_NAMES), ...Object.values(LIBRARY_SPAN_NAMES)].map(([, said]) => said),
    );
    expect(phrases.filter((phrase) => server.has(phrase))).toEqual([]);
  });

  it("is filed under its router's area", () => {
    const routers = new Set(Object.keys(PROCEDURE_PHRASES).map((path) => path.split(".")[0]));
    expect([...routers].filter((router) => ROUTER_AREAS[router ?? ""] === undefined)).toEqual([]);
    for (const area of Object.values(ROUTER_AREAS)) expect(area).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
    expect(procedureSpan("sessions.historyItems")).toEqual({
      name: "load session messages",
      op: "mend.web.session",
    });
    expect(procedureSpan("queuedSessions.list")).toEqual({
      name: "list queued sessions",
      op: "mend.web.queued_session",
    });
  });

  it("still reads as words for a procedure the table lacks", () => {
    expect(procedureSpan("widgets.listOpen")).toEqual({
      name: "call widgets list open",
      op: "mend.web.widgets",
    });
  });
});

import {
  AcpStatus,
  AcpStatusAttached,
  AcpStatusChange,
  AcpStatusErrorCode,
  AcpStatusGone,
  AcpStatusLinks,
  AcpStatusNoSession,
  AcpStatusPreview,
  AcpStatusService,
  AcpStatusSession,
} from "@mend/acp/status";
import { AgentActivityKind, SessionAskKind, SessionStatus } from "@mend/domain/workbench";
import { Arbitrary, Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  acpStatus,
  acpStatusErrorCode,
  statusAttached,
  statusChange,
  statusGone,
  statusLinks,
  statusNoSession,
  statusPreview,
  statusService,
  statusSession,
} from "./status";

// The plugin cannot import Effect at runtime, so `shared/status.ts` mirrors `AcpStatus` in zod.
// These tests fail when either side changes without the other.

const pairs: ReadonlyArray<
  readonly [string, { readonly fields: Record<string, unknown> }, z.ZodObject]
> = [
  ["attached", AcpStatusAttached, statusAttached],
  ["no-session", AcpStatusNoSession, statusNoSession],
  ["gone", AcpStatusGone, statusGone],
  ["session", AcpStatusSession, statusSession],
  ["change", AcpStatusChange, statusChange],
  ["preview", AcpStatusPreview, statusPreview],
  ["service", AcpStatusService, statusService],
  ["links", AcpStatusLinks, statusLinks],
];

describe("the plugin's status schema mirrors mend acp status", () => {
  it.each(pairs)("has the same fields in %s", (_name, effect, mirror) => {
    expect(Object.keys(mirror.shape).toSorted()).toEqual(Object.keys(effect.fields).toSorted());
  });

  it("knows every session status, ask, activity and error code Mend sends", () => {
    const session = statusSession.shape;
    expect(session.status.options.toSorted()).toEqual([...SessionStatus.literals].toSorted());
    const ask = session.ask.unwrap().shape.kind;
    expect(ask.options.toSorted()).toEqual([...SessionAskKind.literals].toSorted());
    const activity = session.activity.unwrap().shape.kind;
    expect(activity.options.toSorted()).toEqual([...AgentActivityKind.literals].toSorted());
    expect(acpStatusErrorCode.options.toSorted()).toEqual(
      [...AcpStatusErrorCode.literals].toSorted(),
    );
  });

  it("reads every status mend acp status can print", async () => {
    const samples = await Effect.runPromise(
      Arbitrary.sampleEffect(Arbitrary.schema(AcpStatus), { count: 300, seed: 1598 }),
    );
    const encode = Schema.encodeSync(Schema.toCodecJson(AcpStatus));
    const states = new Set<string>();
    for (const sample of samples) {
      // Through JSON, as the CLI prints it.
      const printed: unknown = JSON.parse(JSON.stringify(encode(sample)));
      const read = acpStatus.safeParse(printed);
      expect(read.error).toBeUndefined();
      states.add(sample.state);
    }
    expect([...states].toSorted()).toEqual(["attached", "gone", "no-session"]);
  });
});

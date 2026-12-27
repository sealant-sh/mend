import { Schema } from "effect";

import type { AgentInputAnswers, AgentInputQuestion } from "./agent-protocol.ts";
import {
  type Charter,
  type CharterAnswer,
  CHARTER_TOPICS,
  type CharterEdit,
  type CharterTopic,
  CharterApi,
  CharterSentry,
  DiscoveryReading,
  type FeatureMap,
  type Outline,
  type OutlineArea,
  type OutlineFeature,
} from "./feature-map.ts";

// The interview Generate feature map holds (ADR 0033): the questions the agent asks through Mend,
// the answers as the map's charter, and the outline a person edits before mapping starts.

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The charter's own topic a question names, in any case; null for a topic of the agent's. */
export const charterTopicOf = (topic: string): CharterTopic | null =>
  CHARTER_TOPICS.find((each) => sameName(each, topic)) ?? null;

const label = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(240));
const sentence = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(600));
const paths = Schema.Array(label).check(Schema.isMaxLength(20));

/** What an answer settles in the charter's own fields, beside its words. */
export const CharterSettlement = Schema.Struct({
  include: Schema.optionalKey(paths),
  exclude: Schema.optionalKey(paths),
  apis: Schema.optionalKey(Schema.Array(CharterApi).check(Schema.isMaxLength(20))),
  engines: Schema.optionalKey(paths),
  excludeQueries: Schema.optionalKey(paths),
  sentry: Schema.optionalKey(CharterSentry),
});
export type CharterSettlement = typeof CharterSettlement.Type;

/** The areas an answer would give, and some of the features in each, for the map to preview. */
const PreviewArea = Schema.Struct({
  name: label,
  features: Schema.Array(label).check(Schema.isMaxLength(40)),
});
export type PreviewArea = typeof PreviewArea.Type;

const AskOption = Schema.Struct({
  label,
  description: Schema.optionalKey(sentence),
  recommended: Schema.optionalKey(Schema.Boolean),
  outline: Schema.optionalKey(Schema.Array(PreviewArea).check(Schema.isMaxLength(40))),
  settles: Schema.optionalKey(CharterSettlement),
});
export type AskOption = typeof AskOption.Type;

/** What a skipped question is answered with, on every surface that shows it. */
export const SKIP_QUESTION = "Skip this question";
/** The one answer that accepts an outline, on every surface that shows it. */
export const START_MAPPING = "Start mapping";

/** Input schema for the `feature_map_ask` Mend MCP tool. */
export const FeatureMapAskInput = Schema.Struct({
  topic: label,
  question: sentence,
  facts: Schema.Array(sentence).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  options: Schema.Array(AskOption).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(6),
    Schema.makeFilter(
      (options) =>
        (new Set(options.map((option) => option.label.toLowerCase())).size === options.length &&
          !options.some((option) => sameName(option.label, SKIP_QUESTION))) ||
        "Give each option its own label.",
    ),
  ),
});
export type FeatureMapAskInput = typeof FeatureMapAskInput.Type;

/** Input schema for the `feature_map_propose_outline` Mend MCP tool. */
export const FeatureMapOutlineInput = Schema.Struct({
  areas: Schema.Array(
    Schema.Struct({
      name: label,
      features: Schema.Array(
        Schema.Struct({ name: label, summary: Schema.optionalKey(label) }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  settled: Schema.optionalKey(CharterSettlement),
});
export type FeatureMapOutlineInput = typeof FeatureMapOutlineInput.Type;

/** Input schema for the `feature_map_reading` Mend MCP tool. */
export const FeatureMapReadingInput = Schema.Struct({
  sources: DiscoveryReading.fields.sources,
  found: Schema.optionalKey(DiscoveryReading.fields.found),
});
export type FeatureMapReadingInput = typeof FeatureMapReadingInput.Type;

/**
 * What a waiting request of the interview's carries as its `detail`, for the surfaces that show
 * more than a question and its choices: the facts apart, the recommendation and each answer's areas.
 */
export const FeatureMapRequest = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("feature-map"),
    kind: Schema.Literal("ask"),
    /** Which question of the interview it is, from 1, and how many there can be. */
    number: Schema.Int,
    limit: Schema.Int,
    ...FeatureMapAskInput.fields,
  }),
  Schema.Struct({
    source: Schema.Literal("feature-map"),
    kind: Schema.Literal("outline"),
    areas: Schema.Int,
    features: Schema.Int,
  }),
]);
export type FeatureMapRequest = typeof FeatureMapRequest.Type;
export type FeatureMapAskRequest = Extract<FeatureMapRequest, { readonly kind: "ask" }>;

/** The interview's part of a request's `detail`; null for any other request. */
export const featureMapRequestOf = (detail: unknown): FeatureMapRequest | null =>
  Schema.is(FeatureMapRequest)(detail) ? detail : null;

/** The option the agent recommends: the first it marked, else its first. */
export const recommendedOption = (options: readonly AskOption[]): AskOption | undefined =>
  options.find((option) => option.recommended === true) ?? options[0];

const QUESTION_ID = "answer";

/**
 * The question as every surface that reads an agent's questions shows it. The facts go under the
 * question, since most surfaces show nothing else, and Skip is a choice, so it works everywhere.
 */
export const askQuestions = (ask: FeatureMapAskInput): readonly [AgentInputQuestion] => {
  const recommended = recommendedOption(ask.options);
  return [
    {
      id: QUESTION_ID,
      header: ask.topic,
      question: [ask.question, "", ...ask.facts.map((fact) => `- ${fact}`)].join("\n"),
      options: [
        ...ask.options.map((option) => ({
          label: option.label,
          description:
            [option === recommended ? "Recommended." : null, option.description ?? null]
              .filter((part) => part !== null)
              .join(" ") || null,
        })),
        {
          label: SKIP_QUESTION,
          description: `Mend goes with its recommendation: ${recommended?.label ?? "its own choice"}.`,
        },
      ],
      multiSelect: false,
    },
  ];
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

export const outlineCounts = (outline: Outline) => ({
  areas: outline.areas.length,
  features: outline.areas.reduce((sum, area) => sum + area.features.length, 0),
});

/** The outline as a question: starting is the one choice, and words ask for something else. */
export const outlineQuestions = (outline: Outline): readonly [AgentInputQuestion] => {
  const { areas, features } = outlineCounts(outline);
  return [
    {
      id: QUESTION_ID,
      header: "Outline",
      question: [
        `Map ${areas === 1 ? "this" : "these"} ${plural(areas, "area")} and ${plural(features, "feature")}?`,
        "",
        ...outline.areas.map((area) => `- ${area.name} (${area.features.length})`),
      ].join("\n"),
      options: [
        {
          label: START_MAPPING,
          description: "Recommended. Or say what to change, or edit the outline on the map.",
        },
      ],
      multiSelect: false,
    },
  ];
};

/** What a person said to a question, read against its options. */
export interface InterviewAnswer {
  readonly option: AskOption | null;
  /** Their own words: the whole answer, or a note beside the option. */
  readonly words: string;
  readonly skipped: boolean;
  /** The answer as one text, for the charter and the agent. */
  readonly text: string;
  readonly recommended: boolean;
}

const valuesOf = (answers: AgentInputAnswers): readonly string[] =>
  (answers[QUESTION_ID] ?? Object.values(answers)[0] ?? []).filter((each) => each.trim() !== "");

export const readAnswer = (
  ask: Pick<FeatureMapAskInput, "options">,
  answers: AgentInputAnswers,
): InterviewAnswer => {
  const recommended = recommendedOption(ask.options);
  const [first, ...rest] = valuesOf(answers);
  if (first === undefined || sameName(first, SKIP_QUESTION)) {
    // Words beside a skip are still something the person said.
    const words = rest.join("\n").trim();
    return {
      option: recommended ?? null,
      words,
      skipped: true,
      text: [recommended?.label ?? "", words].filter((part) => part !== "").join("\n"),
      recommended: words === "",
    };
  }
  const option = ask.options.find((each) => sameName(each.label, first)) ?? null;
  const words = (option === null ? [first, ...rest] : rest).join("\n").trim();
  return {
    option,
    words,
    skipped: false,
    text: [option?.label ?? "", words].filter((part) => part !== "").join("\n"),
    recommended: option !== null && option === recommended && words === "",
  };
};

/** What a person said to the outline: start as it stands, or the words saying what to change. */
export const readOutlineAnswer = (
  answers: AgentInputAnswers,
): { readonly accepted: true } | { readonly accepted: false; readonly words: string } => {
  const values = valuesOf(answers);
  const words = values
    .filter((each) => !sameName(each, START_MAPPING))
    .join("\n")
    .trim();
  return words === "" && values.length > 0 ? { accepted: true } : { accepted: false, words };
};

const emptyCharter = (session: string, now: number): Charter => ({
  settledAt: now,
  session,
  scope: { include: [], exclude: [] },
  featureSize: "",
  apis: [],
  queries: { engines: [], exclude: [] },
  answers: [],
});

const withSettled = (charter: Charter, settles: CharterSettlement | undefined): Charter =>
  settles === undefined
    ? charter
    : {
        ...charter,
        scope: {
          include: settles.include ?? charter.scope.include,
          exclude: settles.exclude ?? charter.scope.exclude,
        },
        apis: settles.apis ?? charter.apis,
        queries: {
          engines: settles.engines ?? charter.queries.engines,
          exclude: settles.excludeQueries ?? charter.queries.exclude,
        },
        ...(settles.sentry === undefined ? {} : { sentry: settles.sentry }),
      };

const withAnswer = (answers: readonly CharterAnswer[], next: CharterAnswer) =>
  answers.some((each) => sameName(each.topic, next.topic))
    ? answers.map((each) => (sameName(each.topic, next.topic) ? next : each))
    : [...answers, next].slice(-24);

/**
 * A person's answer, written into the map's charter by the session that asked. Null when it changes
 * nothing: the session no longer generates this map, or this answer is already there.
 */
export const applyInterviewAnswer = (
  map: FeatureMap,
  input: {
    readonly sessionId: string;
    readonly ask: FeatureMapAskInput;
    readonly answers: AgentInputAnswers;
    readonly now: number;
  },
): FeatureMap | null => {
  if (map.discovery?.session !== input.sessionId) return null;
  const answer = readAnswer(input.ask, input.answers);
  const next: CharterAnswer = {
    topic: input.ask.topic,
    question: input.ask.question,
    answer: answer.text,
    recommended: answer.recommended,
  };
  const before = map.charter;
  if (
    before?.session === input.sessionId &&
    before.answers.some(
      (each) =>
        each.topic === next.topic &&
        each.question === next.question &&
        each.answer === next.answer &&
        each.recommended === next.recommended,
    )
  )
    return null;
  const base = before ?? emptyCharter(input.sessionId, input.now);
  const topic = charterTopicOf(input.ask.topic);
  const settled: Charter = {
    ...withSettled(base, answer.option?.settles),
    settledAt: input.now,
    session: input.sessionId,
    answers: withAnswer(base.answers, next),
    ...(topic === "Feature size" ? { featureSize: answer.text } : {}),
    ...(topic === "Slicing"
      ? {
          slicing: {
            kind: (answer.option?.label ?? answer.words).split("\n")[0]?.slice(0, 240).trim() ?? "",
            description: answer.words || (answer.option?.description ?? ""),
            areas: (answer.option?.outline ?? []).map((area) => area.name),
          },
        }
      : {}),
  };
  return { ...map, charter: settled };
};

/** The outline the agent proposes, waiting for a person. Null when the session isn't generating. */
export const applyOutlineProposal = (
  map: FeatureMap,
  input: FeatureMapOutlineInput,
  ctx: { readonly sessionId: string; readonly uid: () => string; readonly now: number },
): FeatureMap | null => {
  const { discovery } = map;
  if (!discovery || discovery.session !== ctx.sessionId) return null;
  const areas: OutlineArea[] = [];
  const seen = new Set<string>();
  for (const area of input.areas) {
    const features = area.features.flatMap((feature): OutlineFeature[] => {
      const key = feature.name.toLowerCase();
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ id: ctx.uid(), ...feature }];
    });
    const into = areas.findIndex((each) => sameName(each.name, area.name));
    const held = areas[into];
    if (held) areas[into] = { ...held, features: [...held.features, ...features].slice(0, 80) };
    else if (features.length > 0) areas.push({ id: ctx.uid(), name: area.name, features });
  }
  return {
    ...map,
    ...(input.settled === undefined
      ? {}
      : {
          charter: withSettled(map.charter ?? emptyCharter(ctx.sessionId, ctx.now), input.settled),
        }),
    discovery: { ...discovery, phase: "outline", outline: { areas } },
  };
};

/**
 * The person accepted the outline: mapping starts, and its areas are the charter's. Null when
 * there is no outline of this session's waiting, or it was accepted already.
 */
export const applyOutlineAccepted = (
  map: FeatureMap,
  ctx: { readonly sessionId: string; readonly now: number },
): FeatureMap | null => {
  const { discovery } = map;
  if (discovery?.session !== ctx.sessionId || discovery.phase !== "outline" || !discovery.outline)
    return null;
  const charter = map.charter ?? emptyCharter(ctx.sessionId, ctx.now);
  return {
    ...map,
    charter: {
      ...charter,
      session: ctx.sessionId,
      settledAt: ctx.now,
      slicing: {
        kind: charter.slicing?.kind ?? "As outlined",
        description: charter.slicing?.description ?? "",
        areas: discovery.outline.areas.map((area) => area.name),
      },
    },
    discovery: { ...discovery, phase: "mapping" },
  };
};

/** One change a person makes to the outline on the map. */
export type OutlineEdit =
  | { readonly kind: "rename-area"; readonly area: string; readonly name: string }
  | { readonly kind: "merge-areas"; readonly area: string; readonly into: string }
  | { readonly kind: "remove-area"; readonly area: string }
  | { readonly kind: "rename-feature"; readonly feature: string; readonly name: string }
  | { readonly kind: "move-feature"; readonly feature: string; readonly area: string }
  | { readonly kind: "move-to-new-area"; readonly feature: string }
  | { readonly kind: "merge-features"; readonly feature: string; readonly into: string }
  | { readonly kind: "split-feature"; readonly feature: string }
  | { readonly kind: "remove-feature"; readonly feature: string };

const freeName = (taken: readonly string[], wanted: string) => {
  const used = new Set(taken.map((each) => each.trim().toLowerCase()));
  if (!used.has(wanted.toLowerCase())) return wanted;
  let n = 2;
  while (used.has(`${wanted} ${n}`.toLowerCase())) n++;
  return `${wanted} ${n}`;
};

/**
 * The outline after one edit. A name already taken by another area or feature merges the two, since
 * the map keeps names apart; an area left empty goes. An edit that would leave nothing, or names
 * something that isn't there, changes nothing.
 */
export const editOutline = (outline: Outline, edit: OutlineEdit, uid: () => string): Outline => {
  const allFeatures = outline.areas.flatMap((area) => area.features);
  const done = (areas: readonly OutlineArea[]): Outline => {
    const kept = areas.filter((area) => area.features.length > 0);
    return kept.length === 0 ? outline : { areas: kept };
  };
  const without = (id: string) =>
    outline.areas.map((area) => ({
      ...area,
      features: area.features.filter((feature) => feature.id !== id),
    }));
  const updated = (id: string, change: (feature: OutlineFeature) => readonly OutlineFeature[]) =>
    outline.areas.map((area) => ({
      ...area,
      features: area.features.flatMap((feature) =>
        feature.id === id ? change(feature) : [feature],
      ),
    }));
  switch (edit.kind) {
    case "rename-area": {
      const name = edit.name.trim().slice(0, 240);
      if (name === "") return outline;
      const taken = outline.areas.find(
        (area) => area.id !== edit.area && sameName(area.name, name),
      );
      if (taken)
        return editOutline(outline, { kind: "merge-areas", area: edit.area, into: taken.id }, uid);
      return done(outline.areas.map((area) => (area.id === edit.area ? { ...area, name } : area)));
    }
    case "merge-areas": {
      const from = outline.areas.find((area) => area.id === edit.area);
      const into = outline.areas.find((area) => area.id === edit.into);
      if (!from || !into || from.id === into.id) return outline;
      if (from.features.length + into.features.length > 80) return outline;
      return done(
        outline.areas.flatMap((area) =>
          area.id === from.id
            ? []
            : area.id === into.id
              ? [{ ...area, features: [...area.features, ...from.features] }]
              : [area],
        ),
      );
    }
    case "remove-area":
      return done(outline.areas.filter((area) => area.id !== edit.area));
    case "rename-feature": {
      const name = edit.name.trim().slice(0, 240);
      if (name === "") return outline;
      const taken = allFeatures.find(
        (feature) => feature.id !== edit.feature && sameName(feature.name, name),
      );
      if (taken)
        return editOutline(
          outline,
          { kind: "merge-features", feature: edit.feature, into: taken.id },
          uid,
        );
      return done(updated(edit.feature, (feature) => [{ ...feature, name }]));
    }
    case "move-feature": {
      const moved = allFeatures.find((feature) => feature.id === edit.feature);
      const into = outline.areas.find((area) => area.id === edit.area);
      if (!moved || !into || into.features.length >= 80) return outline;
      if (into.features.some((feature) => feature.id === moved.id)) return outline;
      return done(
        without(moved.id).map((area) =>
          area.id === edit.area ? { ...area, features: [...area.features, moved] } : area,
        ),
      );
    }
    case "move-to-new-area": {
      const moved = allFeatures.find((feature) => feature.id === edit.feature);
      if (!moved || outline.areas.length >= 40) return outline;
      const name = freeName(
        outline.areas.map((area) => area.name),
        "New area",
      );
      return done([...without(moved.id), { id: uid(), name, features: [moved] }]);
    }
    case "merge-features": {
      const from = allFeatures.find((feature) => feature.id === edit.feature);
      const into = allFeatures.find((feature) => feature.id === edit.into);
      if (!from || !into || from.id === into.id) return outline;
      const summary = [into.summary, `Includes ${from.name}.`, from.summary]
        .filter((part) => part !== undefined)
        .join(" ")
        .slice(0, 240)
        .trim();
      return done(
        without(from.id).map((area) => ({
          ...area,
          features: area.features.map((feature) =>
            feature.id === into.id ? { ...feature, summary } : feature,
          ),
        })),
      );
    }
    case "split-feature": {
      const holder = outline.areas.find((area) =>
        area.features.some((feature) => feature.id === edit.feature),
      );
      if (!holder || holder.features.length >= 80) return outline;
      return done(
        updated(edit.feature, (feature) => [
          feature,
          {
            id: uid(),
            name: freeName(
              allFeatures.map((each) => each.name),
              feature.name.slice(0, 230),
            ),
            summary: `Split from ${feature.name}.`.slice(0, 240).trim(),
          },
        ]),
      );
    }
    case "remove-feature":
      return done(without(edit.feature));
  }
};

/** An outline a person edited, saved while it waits. Null when none waits any more. */
export const applyOutlineEdit = (map: FeatureMap, outline: Outline): FeatureMap | null =>
  map.discovery?.phase === "outline" && map.discovery.outline
    ? { ...map, discovery: { ...map.discovery, outline } }
    : null;

/** The charter as a person edited it. Null when the map has none to edit. */
export const applyCharterEdit = (
  map: FeatureMap,
  edit: CharterEdit,
  now: number,
): FeatureMap | null =>
  map.charter === undefined
    ? null
    : {
        ...map,
        charter: {
          settledAt: map.charter.settledAt,
          session: map.charter.session,
          editedAt: now,
          ...edit,
        },
      };

/** Whether the interview still runs: nothing is mapped until its outline is accepted. */
export const inInterview = (discovery: FeatureMap["discovery"]): boolean =>
  discovery?.phase === "reading" ||
  discovery?.phase === "questions" ||
  discovery?.phase === "outline";

/**
 * Generation called off. Before mapping started nothing of it stays: the charter goes back to the
 * one the interview began from. Once features are being saved, what is settled stays.
 */
export const cancelDiscovery = (map: FeatureMap): FeatureMap => {
  const { discovery } = map;
  const stopped: FeatureMap = { ...map, discovery: null };
  if (!inInterview(discovery) || discovery?.previousCharter === undefined) return stopped;
  if (discovery.previousCharter !== null) return { ...stopped, charter: discovery.previousCharter };
  const { charter: _settled, ...without } = stopped;
  return without;
};

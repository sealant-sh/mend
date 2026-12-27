import { charterTopicOf } from "@mend/domain/feature-interview";
import {
  type Charter,
  type CharterApi,
  type CharterEdit,
  CHARTER_TOPICS,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@mend/ui/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@mend/ui/components/ui/sheet";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

const API_KINDS = {
  openapi: "OpenAPI",
  trpc: "tRPC",
  graphql: "GraphQL",
  grpc: "gRPC",
  routes: "HTTP routes",
} as const satisfies Record<CharterApi["kind"], string>;
const API_MODES = {
  link: "The spec is the source",
  generate: "Generated from the code",
} as const satisfies Record<CharterApi["mode"], string>;

const dayOf = (at: number) =>
  new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(at));

function Chips({
  items,
  mono = false,
}: {
  readonly items: readonly string[];
  readonly mono?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {items.map((item) => (
        <li
          key={item}
          className={`rounded-md bg-muted px-2 py-0.5 wrap-anywhere ${mono ? "font-mono text-meta" : "text-row"}`}
        >
          {item}
        </li>
      ))}
    </ul>
  );
}

const muted = (words: string) => <p className="text-row text-muted-foreground">{words}</p>;

/** What the charter holds for a topic beside the answer's own words. */
function TopicDetail({ charter, topic }: { readonly charter: Charter; readonly topic: string }) {
  switch (charterTopicOf(topic)) {
    case "Slicing":
      return charter.slicing === undefined ? null : (
        <>
          <Chips items={charter.slicing.areas} />
          {charter.slicing.description === "" ? null : muted(charter.slicing.description)}
        </>
      );
    case "Scope":
      return (
        <>
          {charter.scope.include.length === 0
            ? null
            : muted(`Mapped: ${charter.scope.include.join(", ")}`)}
          {charter.scope.exclude.length === 0 ? null : (
            <>
              <Chips items={charter.scope.exclude} mono />
              {muted("Left out.")}
            </>
          )}
        </>
      );
    case "APIs":
      return charter.apis.length === 0 ? null : (
        <ul className="grid gap-1 text-row text-muted-foreground">
          {charter.apis.map((api) => (
            <li key={`${api.kind}:${api.source}`} className="wrap-anywhere">
              {API_KINDS[api.kind]} · <span className="font-mono text-meta">{api.source}</span> ·{" "}
              {API_MODES[api.mode].toLowerCase()}
            </li>
          ))}
        </ul>
      );
    case "Queries":
      return (
        <>
          <Chips items={charter.queries.engines} />
          {charter.queries.exclude.length === 0
            ? null
            : muted(`Left out: ${charter.queries.exclude.join(", ")}`)}
        </>
      );
    case "Sentry":
      return charter.sentry === undefined
        ? null
        : muted(`${charter.sentry.projects.join(", ")}, environment ${charter.sentry.environment}`);
    case "Feature size":
    case null:
      return null;
  }
}

interface TopicRow {
  readonly topic: string;
  readonly answer: string;
  /** Where it was asked in the interview; null for what the outline settled. */
  readonly number: number | null;
}

/** How the map is divided first: it is what people open this to see. */
const TOPIC_ORDER: readonly string[] = [
  "Slicing",
  ...CHARTER_TOPICS.filter((topic) => topic !== "Slicing"),
];

/** The charter's topics: its own in their order, then any the agent added. */
const topicsOf = (charter: Charter): readonly TopicRow[] => {
  const asked = charter.answers.map(
    (each, at): TopicRow => ({
      topic: charterTopicOf(each.topic) ?? each.topic,
      answer: each.answer,
      number: at + 1,
    }),
  );
  // The accepted outline settles the slicing too, when nobody was asked.
  const outlined: readonly TopicRow[] =
    charter.slicing === undefined || asked.some((each) => each.topic === "Slicing")
      ? []
      : [{ topic: "Slicing", answer: charter.slicing.kind, number: null }];
  const place = (topic: string) => {
    const at = TOPIC_ORDER.indexOf(topic);
    return at === -1 ? TOPIC_ORDER.length : at;
  };
  return [...outlined, ...asked].toSorted((a, b) => place(a.topic) - place(b.topic));
};

/** Map charter (Doop C1): how the people of this project want its map organised. */
export function CharterSheet({
  projectId,
  charter,
  editable,
  generating,
  onClose,
  onRegrill,
}: {
  readonly projectId: string;
  readonly charter: Charter;
  readonly editable: boolean;
  /** A run is under way: it reads the charter, so neither button applies until it ends. */
  readonly generating: boolean;
  readonly onClose: () => void;
  readonly onRegrill: () => void;
}) {
  const [editing, edit] = useState(false);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" size="md" className="gap-0 p-0">
        <SheetHeader className="shrink-0 px-5 pt-5 pr-12 pb-1">
          <SheetTitle className="text-title font-semibold">
            {editing ? "Edit charter" : "Map charter"}
          </SheetTitle>
          <SheetDescription>
            {editing
              ? "The next update follows what you save here. The map stays as it is until then."
              : `Settled in Generate feature map on ${dayOf(charter.settledAt)}${
                  charter.editedAt === undefined ? "" : `, edited on ${dayOf(charter.editedAt)}`
                }. Update from recent changes follows it, so it asks only about something new.`}
          </SheetDescription>
        </SheetHeader>
        {editing ? (
          <CharterForm projectId={projectId} charter={charter} onDone={() => edit(false)} />
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-5">
              {topicsOf(charter).map((each) => (
                <section key={each.topic} className="grid gap-2 border-b py-4 last:border-b-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <h3 className="font-semibold">{each.topic}</h3>
                    {each.number === null ? null : (
                      <span className="text-meta text-muted-foreground tabular-nums">
                        Q{each.number}
                      </span>
                    )}
                  </div>
                  <p className="wrap-anywhere whitespace-pre-wrap">{each.answer}</p>
                  <TopicDetail charter={charter} topic={each.topic} />
                </section>
              ))}
            </div>
            {editable ? (
              <SheetFooter className="shrink-0 flex-row justify-end gap-2 border-t px-5 py-3 max-lg:[&_button]:min-h-11">
                <Button variant="outline" disabled={generating} onClick={onRegrill}>
                  Re-grill structure…
                </Button>
                <Button variant="outline" disabled={generating} onClick={() => edit(true)}>
                  Edit charter…
                </Button>
              </SheetFooter>
            ) : null}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

const linesOf = (text: string): readonly string[] => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

function Field({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-meta font-medium">
        {label}
      </label>
      {children(id)}
      {hint === undefined ? null : <p className="text-meta text-muted-foreground">{hint}</p>}
    </div>
  );
}

function Lines({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field label={label} hint="One per line.">
      {(id) => (
        <Textarea
          id={id}
          rows={3}
          className="font-mono text-meta"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

interface ApiRow extends CharterApi {
  readonly key: number;
}

/** The charter by hand: each answer in its own words, and the lists the next run reads. */
function CharterForm({
  projectId,
  charter,
  onDone,
}: {
  readonly projectId: string;
  readonly charter: Charter;
  readonly onDone: () => void;
}) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const save = useMutation(trpc.projects.editFeatureMapCharter.mutationOptions());
  const topics = topicsOf(charter);
  const [answers, setAnswers] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(topics.map((each) => [each.topic, each.answer])),
  );
  const [areas, setAreas] = useState((charter.slicing?.areas ?? []).join("\n"));
  const [include, setInclude] = useState(charter.scope.include.join("\n"));
  const [exclude, setExclude] = useState(charter.scope.exclude.join("\n"));
  const [engines, setEngines] = useState(charter.queries.engines.join("\n"));
  const [noQueries, setNoQueries] = useState(charter.queries.exclude.join("\n"));
  const [apis, setApis] = useState<ReadonlyArray<ApiRow>>(() =>
    charter.apis.map((api, key) => ({ ...api, key })),
  );
  const answerOf = (topic: string) => (answers[topic] ?? "").trim();
  const setApi = (key: number, change: Partial<CharterApi>) =>
    setApis(apis.map((api) => (api.key === key ? { ...api, ...change } : api)));
  const tooLong =
    linesOf(areas).length > 40 ||
    [include, exclude, engines, noQueries].some((list) => linesOf(list).length > 20);

  const submit = () => {
    const kind = answerOf("Slicing").split("\n")[0]?.slice(0, 240) ?? "";
    const next: CharterEdit = {
      ...(kind === ""
        ? {}
        : {
            slicing: {
              kind,
              description: charter.slicing?.description ?? "",
              areas: [...linesOf(areas)],
            },
          }),
      scope: { include: [...linesOf(include)], exclude: [...linesOf(exclude)] },
      featureSize: answerOf("Feature size"),
      apis: apis.flatMap(({ kind: api, source, mode }) =>
        source.trim() === "" ? [] : [{ kind: api, source: source.trim(), mode }],
      ),
      queries: { engines: [...linesOf(engines)], exclude: [...linesOf(noQueries)] },
      ...(charter.sentry === undefined ? {} : { sentry: charter.sentry }),
      answers: charter.answers.map((each) => {
        const topic = charterTopicOf(each.topic) ?? each.topic;
        const answer = answerOf(topic);
        return answer === "" || answer === each.answer
          ? each
          : { ...each, answer, recommended: false };
      }),
    };
    save.mutate(
      { id: projectId, charter: next },
      {
        onSuccess: () => {
          void client.invalidateQueries(trpc.projects.featureMap.queryFilter({ id: projectId }));
          onDone();
        },
      },
    );
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!tooLong && !save.isPending) submit();
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5">
        {topics.map((each) => (
          <fieldset
            key={each.topic}
            className="grid gap-3 border-b py-4 last:border-b-0"
            disabled={save.isPending}
          >
            <legend className="float-left w-full font-semibold">{each.topic}</legend>
            <Field label="Answer">
              {(id) => (
                <Textarea
                  id={id}
                  rows={2}
                  required
                  maxLength={4000}
                  value={answers[each.topic] ?? ""}
                  onChange={(event) => setAnswers({ ...answers, [each.topic]: event.target.value })}
                />
              )}
            </Field>
            {each.topic === "Slicing" ? (
              <Lines label="Areas" value={areas} onChange={setAreas} />
            ) : each.topic === "Scope" ? (
              <>
                <Lines label="Mapped" value={include} onChange={setInclude} />
                <Lines label="Left out" value={exclude} onChange={setExclude} />
              </>
            ) : each.topic === "Queries" ? (
              <>
                <Lines label="Engines and query layers" value={engines} onChange={setEngines} />
                <Lines label="Left out" value={noQueries} onChange={setNoQueries} />
              </>
            ) : each.topic === "APIs" ? (
              <div className="grid gap-2">
                {apis.map((api) => (
                  <div key={api.key} className="grid gap-2 rounded-lg border p-2.5">
                    <div className="flex gap-2">
                      <Input
                        aria-label="API source"
                        className="min-w-0 flex-1 font-mono text-meta"
                        placeholder="openapi/checkout.yaml"
                        maxLength={240}
                        value={api.source}
                        onChange={(event) => setApi(api.key, { source: event.target.value })}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${api.source || "this API"}`}
                        onClick={() => setApis(apis.filter((row) => row.key !== api.key))}
                      >
                        <XIcon className="size-4" />
                      </Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Pick
                        label="Kind of API"
                        value={api.kind}
                        options={API_KINDS}
                        onChange={(kind) => setApi(api.key, { kind })}
                      />
                      <Pick
                        label="Where its spec comes from"
                        value={api.mode}
                        options={API_MODES}
                        onChange={(mode) => setApi(api.key, { mode })}
                      />
                    </div>
                  </div>
                ))}
                {apis.length < 20 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="justify-self-start"
                    onClick={() =>
                      setApis([
                        ...apis,
                        {
                          key: Math.max(-1, ...apis.map((row) => row.key)) + 1,
                          kind: "openapi",
                          source: "",
                          mode: "link",
                        },
                      ])
                    }
                  >
                    <PlusIcon className="size-3.5" />
                    Add API
                  </Button>
                ) : null}
              </div>
            ) : null}
          </fieldset>
        ))}
      </div>
      <SheetFooter className="shrink-0 gap-2 border-t px-5 py-3 max-lg:[&_button]:min-h-11">
        {tooLong ? (
          <p role="alert" className="text-row text-destructive">
            Keep each list to 20 lines, and areas to 40.
          </p>
        ) : null}
        {save.isError ? (
          <p role="alert" className="text-row text-destructive">
            The charter wasn't saved. {failureWords(save.error, "Try again.")}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={save.isPending} onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" disabled={save.isPending || tooLong}>
            {save.isPending ? "Saving…" : "Save charter"}
          </Button>
        </div>
      </SheetFooter>
    </form>
  );
}

function Pick<K extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: K;
  readonly options: Readonly<Record<K, string>>;
  readonly onChange: (value: K) => void;
}) {
  const keys = Object.keys(options).filter((key): key is K => key in options);
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const key = keys.find((each) => each === next);
        if (key !== undefined) onChange(key);
      }}
    >
      <SelectTrigger aria-label={label} className="h-9 w-full">
        <SelectValue>{options[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        {keys.map((key) => (
          <SelectItem key={key} value={key}>
            {options[key]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

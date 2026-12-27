import type { ApiBody, ApiField, ApiOperation, ApiSurface } from "@mend/domain/feature-catalogue";
import { buttonVariants } from "@mend/ui/components/ui/button";
import { CodeBlock, CodeBlockContent } from "@mend/ui/components/ui/code-block";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@mend/ui/components/ui/input-group";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mend/ui/components/ui/tabs";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeftIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import type { ProjectDetailDto } from "#/lib/api";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

import { CodeLink, useMapRepositories } from "../code-link.tsx";
import { CataloguePage, useCatalogueProject } from "./catalogue-page.tsx";
import {
  CopyButton,
  counted,
  FeatureLink,
  LoadFailed,
  Loading,
  Method,
  methodWords,
  NothingCatalogued,
  QueryLine,
} from "./parts.tsx";

const KIND_WORDS: Record<ApiSurface["kind"], string> = {
  openapi: "OpenAPI",
  trpc: "tRPC",
  graphql: "GraphQL",
  grpc: "gRPC",
  routes: "routes",
};

/** Where a surface's operations come from: its spec's path, or what they were made from. */
const surfaceWords = (surface: Pick<ApiSurface, "kind" | "mode" | "source">) =>
  surface.mode === "link" ? surface.source : `Generated from ${KIND_WORDS[surface.kind]}`;

/** A surface's operations under their tags, in the order the spec has them. */
const tagGroups = (surfaces: ReadonlyArray<ApiSurface>, text: string) => {
  const needle = text.trim().toLowerCase();
  return surfaces.flatMap((surface) => {
    const matching = surface.operations.filter(
      (operation) =>
        needle === "" ||
        [
          operation.name,
          operation.path,
          operation.tag,
          operation.summary ?? "",
          operation.feature?.name ?? "",
          methodWords(operation),
        ].some((value) => value.toLowerCase().includes(needle)),
    );
    const byTag = new Map<string, ApiOperation[]>();
    for (const operation of matching)
      byTag.set(operation.tag, [...(byTag.get(operation.tag) ?? []), operation]);
    return [...byTag].map(([tag, operations]) => ({
      key: `${surface.id}:${tag}`,
      tag,
      surface,
      operations,
    }));
  });
};

/** A project's APIs page. */
export function ApisPage({
  projectId,
  operationId,
}: {
  readonly projectId: string;
  readonly operationId: string | undefined;
}) {
  const { detail, counts, generating } = useCatalogueProject(projectId);
  return (
    <CataloguePage
      projectId={projectId}
      view="apis"
      counts={counts}
      actions={
        counts === undefined || counts.operations === 0 ? null : (
          <ExportOpenApi projectId={projectId} projectName={detail.project.name} />
        )
      }
    >
      <ApisView detail={detail} operationId={operationId} generating={generating} />
    </CataloguePage>
  );
}

/**
 * The project's APIs (Doop D1): every operation of every surface by tag on the left, the open one
 * on the right. A phone shows one of the two at a time.
 */
function ApisView({
  detail,
  operationId,
  generating,
}: {
  readonly detail: ProjectDetailDto;
  readonly operationId: string | undefined;
  readonly generating: boolean;
}) {
  const trpc = useTRPC();
  const [text, setText] = useState("");
  const { project } = detail;
  const apis = useQuery(
    trpc.projects.featureMapApis.queryOptions(
      { id: project.id },
      { refetchInterval: generating ? 5000 : false },
    ),
  );
  if (apis.isPending) return <Loading words="Loading the APIs" />;
  if (apis.isError)
    return (
      <LoadFailed
        error={apis.error}
        words="Couldn't load the APIs."
        retry={() => void apis.refetch()}
      />
    );
  const total = apis.data.reduce((sum, surface) => sum + surface.operations.length, 0);
  if (total === 0)
    return <NothingCatalogued projectId={project.id} noun="APIs" generating={generating} />;
  const groups = tagGroups(apis.data, text);
  // A desk always has room for one: the first, until someone opens another.
  const shown = operationId ?? apis.data.flatMap((surface) => surface.operations)[0]?.id;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section
        aria-label="API operations"
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-y-auto max-lg:flex-1 lg:w-90 lg:shrink-0 lg:border-r",
          operationId !== undefined && "max-lg:hidden",
        )}
      >
        <InputGroup className="sticky top-0 z-10 h-10 shrink-0 rounded-none border-0 border-b bg-background shadow-none max-lg:h-11">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label="Find an endpoint"
            placeholder="Find an endpoint"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <InputGroupAddon align="inline-end" className="text-meta">
            {counted(total, "operation", "operations")}
          </InputGroupAddon>
        </InputGroup>
        {groups.length === 0 ? (
          <p className="px-4 py-5 text-row text-muted-foreground">No operations match.</p>
        ) : null}
        <div className="grid gap-3 px-1.5 py-3">
          {groups.map(({ key, tag, surface, operations }) => (
            <section key={key} aria-label={tag}>
              <div className="flex items-baseline justify-between gap-3 px-2.5 py-1.5">
                <h3 className="min-w-0 truncate text-row font-semibold">{tag}</h3>
                <span className="min-w-0 truncate text-meta text-muted-foreground">
                  {surfaceWords(surface)}
                </span>
              </div>
              <ul>
                {operations.map((operation) => (
                  <li key={operation.id}>
                    <Link
                      to="/projects/$projectId/features/apis/{-$operationId}"
                      params={{ projectId: project.id, operationId: operation.id }}
                      aria-current={operation.id === shown ? "true" : undefined}
                      className={cn(
                        "flex min-h-8.5 items-center rounded-lg px-2.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:min-h-11",
                        operation.id === shown
                          ? "lg:bg-selection-inset"
                          : "text-foreground hover:bg-muted/60",
                      )}
                    >
                      <Method operation={operation} />
                      <span
                        className={cn(
                          "min-w-0 truncate font-mono text-meta",
                          operation.deprecated && "text-muted-foreground line-through",
                        )}
                      >
                        {operation.name}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </section>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto",
          operationId === undefined && "max-lg:hidden",
        )}
      >
        <Link
          to="/projects/$projectId/features/apis/{-$operationId}"
          params={{ projectId: project.id }}
          className="flex min-h-11 shrink-0 items-center gap-1 border-b px-3 text-prose text-muted-foreground lg:hidden"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          All APIs
        </Link>
        {shown === undefined ? null : <Operation key={shown} detail={detail} operationId={shown} />}
      </div>
    </div>
  );
}

function Operation({
  detail: { project },
  operationId,
}: {
  readonly detail: ProjectDetailDto;
  readonly operationId: string;
}) {
  const repositories = useMapRepositories(project);
  const trpc = useTRPC();
  const read = useQuery(
    trpc.projects.featureMapOperation.queryOptions({ id: project.id, operation: operationId }),
  );
  if (read.isPending) return <Loading words="Loading the operation" />;
  if (read.isError)
    return (
      <LoadFailed
        error={read.error}
        words="Couldn't load this operation. It may no longer be in the project's APIs."
        retry={() => void read.refetch()}
      />
    );
  const { operation, detail, surface, queries } = read.data;
  const bodies = [
    ...(detail.request === null ? [] : [{ title: "Request", body: detail.request }]),
    ...detail.responses.flatMap(({ status, body }) =>
      body === null ? [] : [{ title: `Response ${status}`, body }],
    ),
  ];
  const examples = bodies.flatMap(({ title, body }) =>
    body.example === null ? [] : [{ title, example: body.example }],
  );
  return (
    <article
      aria-labelledby="operation-name"
      className="grid min-w-0 grid-cols-1 gap-5 p-6 max-lg:p-4"
    >
      <header className="grid min-w-0 grid-cols-1 gap-1.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-meta font-medium">
            {methodWords(operation)}
          </span>
          <h2
            id="operation-name"
            className="min-w-0 flex-1 font-mono text-title font-medium wrap-anywhere"
          >
            {operation.name}
          </h2>
          <div className="flex shrink-0 gap-2 max-lg:w-full">
            {detail.curl === null ? null : (
              <CopyButton text={detail.curl} copied="curl command">
                Copy curl
              </CopyButton>
            )}
            <CopyButton text={detail.schema} copied="schema">
              Copy schema
            </CopyButton>
          </div>
        </div>
        {operation.summary === null ? null : <p className="text-prose">{operation.summary}</p>}
        {detail.description === null || detail.description === operation.summary ? null : (
          <p className="max-w-prose text-row whitespace-pre-line text-muted-foreground">
            {detail.description}
          </p>
        )}
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-row text-muted-foreground [&>div]:flex [&>div]:min-w-0 [&>div]:items-baseline [&>div]:gap-1.5">
          <div>
            <dt>Feature</dt>
            <dd>
              {operation.feature === null ? (
                "None"
              ) : (
                <FeatureLink projectId={project.id} feature={operation.feature} />
              )}
            </dd>
          </div>
          <div>
            <dt>Handler</dt>
            <dd className="min-w-0">
              {operation.source === null ? (
                "Not known"
              ) : (
                <CodeLink
                  className="font-mono text-2xs wrap-anywhere"
                  repositories={repositories}
                  at={surface}
                  file={operation.source.file}
                  line={operation.source.line}
                />
              )}
            </dd>
          </div>
          <div>
            <dt>Auth</dt>
            <dd>{authWords(detail.auth)}</dd>
          </div>
          <div>
            <dt>From</dt>
            <dd className="min-w-0">
              {surface.mode === "link" ? (
                <CodeLink
                  className="font-mono text-2xs wrap-anywhere"
                  repositories={repositories}
                  at={surface}
                  file={surface.source}
                />
              ) : (
                `${KIND_WORDS[surface.kind]}, generated`
              )}
            </dd>
          </div>
          {operation.rpc ? (
            <div>
              <dt>Called at</dt>
              <dd className="font-mono text-2xs wrap-anywhere">
                {operation.method.toUpperCase()} {operation.path}
              </dd>
            </div>
          ) : null}
          {operation.deprecated ? (
            <div>
              <dt className="sr-only">Status</dt>
              <dd>Deprecated</dd>
            </div>
          ) : null}
        </dl>
      </header>
      <Tabs defaultValue="request" className="min-w-0">
        <TabsList variant="line" className="h-auto w-full justify-start gap-x-5 border-b p-0">
          <TabsTrigger value="request" className="flex-none px-0 pb-2 text-row">
            Request
          </TabsTrigger>
          <TabsTrigger value="responses" className="flex-none px-0 pb-2 text-row">
            Responses
          </TabsTrigger>
          {examples.length === 0 ? null : (
            <TabsTrigger value="examples" className="flex-none px-0 pb-2 text-row">
              Examples
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="request" className="grid min-w-0 grid-cols-1 gap-6 pt-3">
          {detail.parameters.length === 0 ? null : (
            <Fields
              title="Parameters"
              fields={detail.parameters.map((parameter) => ({ ...parameter, place: parameter.in }))}
            />
          )}
          {detail.request === null ? null : (
            <Body
              title={detail.requestRequired ? "Body" : "Body, optional"}
              body={detail.request}
            />
          )}
          {detail.parameters.length === 0 && detail.request === null ? (
            <p className="text-row text-muted-foreground">This operation takes no input.</p>
          ) : null}
          <section>
            <h3 className="border-b pb-2 text-row text-muted-foreground">Responses</h3>
            <ul className="divide-y border-b">
              {detail.responses.map((response) => (
                <li key={response.status} className="flex gap-4 py-2 text-row">
                  <span className="w-16 shrink-0 font-mono text-meta">{response.status}</span>
                  <span className="min-w-0 wrap-anywhere">{response.description}</span>
                </li>
              ))}
            </ul>
          </section>
        </TabsContent>
        <TabsContent value="responses" className="grid min-w-0 grid-cols-1 gap-6 pt-3">
          {detail.responses.map((response) =>
            response.body === null ? (
              <section key={response.status}>
                <h3 className="font-mono text-meta font-medium">{response.status}</h3>
                <p className="mt-1 text-row text-muted-foreground">
                  {response.description || "No body."}
                </p>
              </section>
            ) : (
              <Body
                key={response.status}
                title={`${response.status} ${response.description}`.trim()}
                body={response.body}
              />
            ),
          )}
        </TabsContent>
        <TabsContent value="examples" className="grid min-w-0 grid-cols-1 gap-6 pt-4">
          {examples.map(({ title, example }) => (
            <section key={title} className="grid min-w-0 grid-cols-1 gap-2">
              <h3 className="flex flex-wrap items-baseline gap-x-2 text-row font-medium">
                {title}
                {example.made ? (
                  <span className="text-meta font-normal text-muted-foreground">
                    Mend made this one from the schema.
                  </span>
                ) : null}
              </h3>
              <CodeBlock size="sm">
                <CodeBlockContent aria-label={`${title} example`}>{example.text}</CodeBlockContent>
              </CodeBlock>
            </section>
          ))}
        </TabsContent>
      </Tabs>
      {queries.length === 0 ? null : (
        <section>
          <div className="flex items-baseline justify-between gap-3 border-b pb-2">
            <h3 className="text-row font-semibold">Queries</h3>
            <span className="text-meta text-muted-foreground">
              {counted(queries.length, "query runs", "queries run")} under this operation
            </span>
          </div>
          <ul className="divide-y border-b">
            {queries.map((query) => (
              <QueryLine key={query.id} projectId={project.id} query={query} />
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

const authWords = (
  auth: ReadonlyArray<
    ReadonlyArray<{ readonly words: string; readonly scopes: ReadonlyArray<string> }>
  > | null,
): string => {
  if (auth === null) return "Not stated";
  const ways = auth.map((together) =>
    together
      .map(({ words, scopes }) =>
        scopes.length === 0 ? words : `${words} with ${scopes.join(", ")}`,
      )
      .join(" and "),
  );
  return ways.map((way) => (way === "" ? "none" : way)).join(", or ") || "None";
};

function Body({ title, body }: { readonly title: string; readonly body: ApiBody }) {
  return <Fields title={title} note={body.contentType} fields={body.fields} />;
}

// How far a nested field is set in; deeper ones than this stop at the last.
const INSETS = ["", "pl-4", "pl-8", "pl-12", "pl-16"];

/** Each field with its whole path as its key: two parents may each have an `id`. */
const keyed = <F extends ApiField & { readonly place?: string }>(fields: ReadonlyArray<F>) => {
  const path: string[] = [];
  const seen = new Map<string, number>();
  return fields.map((field) => {
    path.length = field.depth;
    path.push(field.name);
    const whole = `${field.place ?? ""}:${path.join(".")}`;
    const times = seen.get(whole) ?? 0;
    seen.set(whole, times + 1);
    return { key: times === 0 ? whole : `${whole}#${times}`, field };
  });
};

/** A request or a response as rows of fields, nested ones set in under their parent. */
function Fields({
  title,
  note,
  fields,
}: {
  readonly title: string;
  readonly note?: string;
  readonly fields: ReadonlyArray<ApiField & { readonly place?: string }>;
}) {
  return (
    <section className="min-w-0">
      <h3 className="flex items-baseline gap-2 pb-1 text-row font-medium">
        {title}
        {note === undefined ? null : (
          <span className="font-mono text-2xs font-normal text-muted-foreground">{note}</span>
        )}
      </h3>
      <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,2fr)] gap-x-3 border-b py-1.5 text-meta text-muted-foreground max-sm:hidden">
        <span>Field</span>
        <span>Type</span>
        <span>Description</span>
      </div>
      <ul className="divide-y border-b max-sm:border-t">
        {keyed(fields).map(({ key, field }) => (
          <li
            key={key}
            className="grid gap-x-3 gap-y-0.5 py-2 text-row sm:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,2fr)]"
          >
            <span className={cn("min-w-0 wrap-anywhere", INSETS[field.depth] ?? "pl-16")}>
              <span className="font-mono text-meta">{field.name}</span>{" "}
              {field.required ? (
                <span className="text-2xs text-muted-foreground">required</span>
              ) : null}
            </span>
            <span className="min-w-0 font-mono text-2xs leading-5 wrap-anywhere text-muted-foreground max-sm:pl-0">
              {field.type}
              {field.place === undefined ? null : ` in ${field.place}`}
            </span>
            <span className="min-w-0 wrap-anywhere">
              {field.description}
              {field.values.length === 0 ? null : (
                <span className="block text-muted-foreground">{field.values.join(" · ")}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const saveFile = (name: string, file: Blob) => {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
};

/** Every surface as one OpenAPI 3.1 document, as a file. */
function ExportOpenApi({
  projectId,
  projectName,
}: {
  readonly projectId: string;
  readonly projectName: string;
}) {
  const trpc = useTRPC();
  const download = useMutation(
    trpc.projects.exportFeatureMapApis.mutationOptions({
      onSuccess: (text, { format }) =>
        saveFile(
          `${projectName.replace(/[^A-Za-z0-9._-]+/g, "-")}-openapi.${format}`,
          new Blob([text], { type: `application/${format}` }),
        ),
      onError: (error) =>
        toast.add({ description: failureWords(error, "Couldn't export the APIs. Try again.") }),
    }),
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={download.isPending}
        className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}
      >
        {download.isPending ? "Exporting…" : "Export OpenAPI 3.1…"}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => download.mutate({ id: projectId, format: "yaml" })}>
          Export as YAML
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => download.mutate({ id: projectId, format: "json" })}>
          Export as JSON
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

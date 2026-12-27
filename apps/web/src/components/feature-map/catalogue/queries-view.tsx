import { type CatalogueQueryRow, filterQueries } from "@mend/domain/feature-catalogue";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { CodeBlock, CodeBlockContent } from "@mend/ui/components/ui/code-block";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@mend/ui/components/ui/input-group";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronLeftIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import type { ProjectDetailDto } from "#/lib/api";
import { useTRPC } from "#/lib/trpc";

import { CodeLink, useMapRepositories } from "../code-link.tsx";
import { CataloguePage, useCatalogueProject } from "./catalogue-page.tsx";
import {
  CopyButton,
  counted,
  FeatureLink,
  LoadFailed,
  Loading,
  NothingCatalogued,
  OperationRow,
} from "./parts.tsx";
import { QUERY_FILTERS, type QuerySearch } from "./query-search.ts";

const FILTER_WORDS: Record<(typeof QUERY_FILTERS)[number], string> = {
  engine: "All engines",
  layer: "All layers",
  operation: "All operations",
  table: "All tables",
  feature: "All features",
};

/** Each filter's choices, from every query there is. */
const choicesOf = (queries: ReadonlyArray<CatalogueQueryRow>) => {
  const values = (each: (query: CatalogueQueryRow) => ReadonlyArray<readonly [string, string]>) =>
    [...new Map(queries.flatMap(each))].toSorted(([, a], [, b]) => a.localeCompare(b));
  return {
    engine: values((query) => [[query.engine, query.engine]]),
    layer: values((query) => [[query.layer, query.layer]]),
    operation: values((query) => [[query.operation, query.operation]]),
    table: values((query) => query.tables.map((table) => [table, table] as const)),
    feature: values((query) => query.features.map(({ id, name }) => [id, name] as const)),
  };
};

const COLUMNS =
  "lg:grid lg:grid-cols-[minmax(0,1.7fr)_minmax(0,0.8fr)_4.5rem_minmax(0,1.1fr)_minmax(0,1.1fr)] lg:items-center lg:gap-3";

/** A project's Queries page. */
export function QueriesPage({
  projectId,
  queryId,
  search,
  onSearch,
}: {
  readonly projectId: string;
  readonly queryId: string | undefined;
  readonly search: QuerySearch;
  readonly onSearch: (next: QuerySearch) => void;
}) {
  const { detail, counts, generating } = useCatalogueProject(projectId);
  return (
    <CataloguePage
      projectId={projectId}
      view="queries"
      counts={counts}
      actions={
        counts === undefined || counts.queries === 0 ? null : (
          <span className="text-meta text-muted-foreground tabular-nums">
            {counted(counts.queries, "query", "queries")} ·{" "}
            {counted(counts.tables, "table", "tables")}
          </span>
        )
      }
    >
      <QueriesView
        detail={detail}
        queryId={queryId}
        search={search}
        onSearch={onSearch}
        generating={generating}
      />
    </CataloguePage>
  );
}

/**
 * The project's database queries (Doop D2): the list with its filters on the left, the open one on
 * the right. A phone shows one of the two at a time.
 */
function QueriesView({
  detail,
  queryId,
  search,
  onSearch,
  generating,
}: {
  readonly detail: ProjectDetailDto;
  readonly queryId: string | undefined;
  readonly search: QuerySearch;
  readonly onSearch: (next: QuerySearch) => void;
  readonly generating: boolean;
}) {
  const trpc = useTRPC();
  const [text, setText] = useState("");
  const { project } = detail;
  const queries = useQuery(
    trpc.projects.featureMapQueries.queryOptions(
      { id: project.id },
      { refetchInterval: generating ? 5000 : false },
    ),
  );
  if (queries.isPending) return <Loading words="Loading the queries" />;
  if (queries.isError)
    return (
      <LoadFailed
        error={queries.error}
        words="Couldn't load the queries."
        retry={() => void queries.refetch()}
      />
    );
  if (queries.data.length === 0)
    return <NothingCatalogued projectId={project.id} noun="queries" generating={generating} />;
  const choices = choicesOf(queries.data);
  const matching = filterQueries(queries.data, { ...search, text });
  const narrowed = text.trim() !== "" || QUERY_FILTERS.some((key) => search[key] !== undefined);
  const shown = queryId ?? matching[0]?.id;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section
        aria-label="Queries"
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto",
          queryId !== undefined && "max-lg:hidden",
        )}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5">
          <InputGroup className="w-52 max-lg:h-11 max-lg:w-full">
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="Find a query or table"
              placeholder="Find a query or table"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </InputGroup>
          {QUERY_FILTERS.map((key) => (
            <DropdownMenu key={key}>
              <DropdownMenuTrigger
                className={cn(buttonVariants({ variant: "outline" }), "max-w-48 max-lg:h-11")}
              >
                <span className="min-w-0 truncate">
                  {choices[key].find(([value]) => value === search[key])?.[1] ?? FILTER_WORDS[key]}
                </span>
                <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80">
                <DropdownMenuRadioGroup
                  value={search[key] ?? ""}
                  onValueChange={(value: string) => {
                    const { [key]: _before, ...rest } = search;
                    onSearch(value === "" ? rest : { ...rest, [key]: value });
                  }}
                >
                  <DropdownMenuRadioItem value="" closeOnClick>
                    {FILTER_WORDS[key]}
                  </DropdownMenuRadioItem>
                  {choices[key].map(([value, words]) => (
                    <DropdownMenuRadioItem key={value} value={value} closeOnClick>
                      {words}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ))}
          {narrowed ? (
            <span role="status" className="text-meta text-muted-foreground tabular-nums">
              {matching.length} of {queries.data.length}
            </span>
          ) : null}
        </div>
        {matching.length === 0 ? (
          <div className="flex flex-wrap items-center gap-3 px-4 py-5 text-row">
            <p className="text-muted-foreground">No queries match.</p>
            <Button
              variant="outline"
              onClick={() => {
                setText("");
                onSearch({});
              }}
            >
              Clear filters
            </Button>
          </div>
        ) : (
          <>
            <div
              aria-hidden
              className={cn(
                "shrink-0 border-b px-4 py-2 text-meta text-muted-foreground max-lg:hidden",
                COLUMNS,
              )}
            >
              <span>Query</span>
              <span>Engine</span>
              <span>Operation</span>
              <span>Tables</span>
              <span>Feature</span>
            </div>
            <ul className="divide-y border-b">
              {matching.map((query) => (
                <li key={query.id}>
                  <Link
                    to="/projects/$projectId/features/queries/{-$queryId}"
                    params={{ projectId: project.id, queryId: query.id }}
                    search={search}
                    aria-current={query.id === shown ? "true" : undefined}
                    className={cn(
                      "grid gap-1 px-4 py-2 text-row outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset max-lg:py-3",
                      COLUMNS,
                      query.id === shown ? "lg:bg-selection-inset" : "hover:bg-muted/60",
                    )}
                  >
                    <span className="grid min-w-0">
                      <span className="truncate font-mono text-meta font-medium">{query.name}</span>
                      <span className="truncate font-mono text-2xs text-muted-foreground">
                        {query.preview}
                      </span>
                    </span>
                    <span className="grid min-w-0 max-lg:hidden">
                      <span className="truncate">{query.engine}</span>
                      <span className="truncate text-meta text-muted-foreground">
                        {query.layer}
                      </span>
                    </span>
                    <span className="font-mono text-2xs max-lg:hidden">{query.operation}</span>
                    <span className="truncate font-mono text-2xs text-muted-foreground max-lg:hidden">
                      {query.tables.join(", ")}
                    </span>
                    <span className="truncate max-lg:hidden">
                      {query.features.map((feature) => feature.name).join(", ")}
                    </span>
                    <span className="truncate text-meta text-muted-foreground lg:hidden">
                      {[query.operation, query.layer, query.tables.join(", ")]
                        .filter((words) => words !== "")
                        .join(" · ")}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-y-auto max-lg:flex-1 lg:w-88 lg:shrink-0 lg:border-l",
          queryId === undefined && "max-lg:hidden",
          shown === undefined && "lg:hidden",
        )}
      >
        <Link
          to="/projects/$projectId/features/queries/{-$queryId}"
          params={{ projectId: project.id }}
          search={search}
          className="flex min-h-11 shrink-0 items-center gap-1 border-b px-3 text-prose text-muted-foreground lg:hidden"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          All queries
        </Link>
        {shown === undefined ? null : <QueryDetail key={shown} detail={detail} queryId={shown} />}
      </div>
    </div>
  );
}

function QueryDetail({
  detail: { project },
  queryId,
}: {
  readonly detail: ProjectDetailDto;
  readonly queryId: string;
}) {
  const repositories = useMapRepositories(project);
  const trpc = useTRPC();
  const read = useQuery(
    trpc.projects.featureMapQuery.queryOptions({ id: project.id, query: queryId }),
  );
  if (read.isPending) return <Loading words="Loading the query" />;
  if (read.isError)
    return (
      <LoadFailed
        error={read.error}
        words="Couldn't load this query. It may no longer be in the project's code."
        retry={() => void read.refetch()}
      />
    );
  const { query, operations } = read.data;
  return (
    <article
      aria-labelledby="query-name"
      className="grid min-w-0 grid-cols-1 gap-5 px-4.5 py-5 max-lg:px-4"
    >
      <header className="grid min-w-0 grid-cols-1 gap-1">
        <h2 id="query-name" className="font-mono text-title font-medium wrap-anywhere">
          {query.name}
        </h2>
        <p className="text-row text-muted-foreground">
          {query.engine} · {query.layer} · {query.operation}
        </p>
        <CodeLink
          className="font-mono text-2xs wrap-anywhere"
          repositories={repositories}
          at={query}
          file={query.file}
          line={query.line}
        />
      </header>
      <section className="grid min-w-0 grid-cols-1 gap-2">
        <CodeBlock size="sm">
          <CodeBlockContent wrap className="data-wrap:wrap-anywhere" aria-label="Statement">
            {query.statement}
          </CodeBlockContent>
        </CodeBlock>
        <div>
          <CopyButton text={query.statement} copied="statement">
            Copy statement
          </CopyButton>
        </div>
      </section>
      {query.notes.length === 0 ? null : (
        <section className="grid min-w-0 grid-cols-1 gap-2">
          <h3 className="text-row text-muted-foreground">Mend&rsquo;s read</h3>
          <ul className="grid min-w-0 grid-cols-1 gap-3">
            {query.notes.map((note) => (
              <li key={note.text} className="grid min-w-0 grid-cols-1 gap-1 text-row">
                <p className="data-wrap:wrap-anywhere">{note.text}</p>
                {note.source === undefined ? null : (
                  <CodeLink
                    className="font-mono text-2xs wrap-anywhere"
                    repositories={repositories}
                    at={query}
                    file={note.source.file}
                    line={note.source.line}
                  />
                )}
                {note.check === undefined ? null : (
                  <div className="grid min-w-0 grid-cols-1 gap-1.5">
                    <CodeBlock size="sm">
                      <CodeBlockContent wrap className="data-wrap:wrap-anywhere" aria-label="Check">
                        {note.check}
                      </CodeBlockContent>
                    </CodeBlock>
                    <div>
                      <CopyButton text={note.check} copied="check command">
                        Copy check command
                      </CopyButton>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <dl className="grid divide-y border-y text-row [&_dt]:text-muted-foreground [&>div]:grid [&>div]:grid-cols-[6rem_minmax(0,1fr)] [&>div]:gap-3 [&>div]:py-2.5">
        <div>
          <dt>Tables</dt>
          <dd className="font-mono text-2xs leading-5 wrap-anywhere">
            {query.tables.join(", ") || "None"}
          </dd>
        </div>
        <div>
          <dt>{query.features.length > 1 ? "Features" : "Feature"}</dt>
          <dd className="grid gap-1">
            {query.features.length === 0
              ? "None"
              : query.features.map((feature) => (
                  <span key={feature.id}>
                    <FeatureLink projectId={project.id} feature={feature} />
                  </span>
                ))}
          </dd>
        </div>
      </dl>
      {operations.length === 0 ? null : (
        <section>
          <h3 className="border-b pb-2 text-row font-semibold">API operations</h3>
          <ul className="divide-y border-b">
            {operations.map((operation) => (
              <OperationRow key={operation.id} projectId={project.id} operation={operation} />
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

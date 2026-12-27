import {
  type ApiOperation,
  type FeatureRef,
  type SourceRef,
  sourceWords,
} from "@mend/domain/feature-catalogue";
import { githubFileUrl } from "@mend/domain/workbench";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@mend/ui/components/ui/empty";
import { Skeleton } from "@mend/ui/components/ui/skeleton";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { copyTextChecked } from "#/lib/clipboard";
import { failureWords } from "#/lib/refusal";

/** "1 operation", "58 operations". */
export const counted = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

/** What an operation is called by: its method, or RPC for a procedure. */
export const methodWords = (operation: Pick<ApiOperation, "method" | "rpc">) =>
  operation.rpc ? "RPC" : operation.method.toUpperCase();

/** A tracked file at the commit it was read at, on GitHub when the project is there. */
export function SourceLink({
  originUrl,
  commit,
  source,
}: {
  readonly originUrl: string | null;
  readonly commit: string;
  readonly source: SourceRef;
}) {
  const url = githubFileUrl(originUrl, commit, source.file);
  const words = <span className="font-mono text-2xs wrap-anywhere">{sourceWords(source)}</span>;
  if (url === null) return words;
  return (
    <a
      href={source.line === undefined ? url : `${url}#L${source.line}`}
      target="_blank"
      rel="noopener noreferrer"
      className="text-info hover:underline"
    >
      {words}
    </a>
  );
}

export function FeatureLink({
  projectId,
  feature,
}: {
  readonly projectId: string;
  readonly feature: FeatureRef;
}) {
  return (
    <Link
      to="/projects/$projectId/features"
      params={{ projectId }}
      search={{ feature: feature.id }}
      className="text-info hover:underline"
    >
      {feature.name}
    </Link>
  );
}

export function CopyButton({
  text,
  copied,
  children,
}: {
  readonly text: string;
  /** What the toast says was copied: "curl command". */
  readonly copied: string;
  readonly children: ReactNode;
}) {
  return (
    <Button
      variant="outline"
      onClick={() => {
        void copyTextChecked(text).then((done) =>
          toast.add({
            description: done
              ? `Copied the ${copied}.`
              : `Couldn't copy the ${copied}. The browser didn't allow it.`,
          }),
        );
      }}
    >
      {children}
    </Button>
  );
}

/** One operation as a hairline row, going to it in the APIs view. */
export function OperationRow({
  projectId,
  operation,
}: {
  readonly projectId: string;
  readonly operation: ApiOperation;
}) {
  return (
    <li>
      <Link
        to="/projects/$projectId/features/apis/{-$operationId}"
        params={{ projectId, operationId: operation.id }}
        className="flex min-h-9 items-center gap-3 py-2 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:min-h-11"
      >
        <Method operation={operation} />
        <span className="max-w-3/4 shrink-0 truncate font-mono text-meta">{operation.name}</span>
        {operation.summary === null ? null : (
          <span className="ml-auto min-w-0 truncate text-meta text-muted-foreground max-sm:hidden">
            {operation.summary}
          </span>
        )}
      </Link>
    </li>
  );
}

export function Method({
  operation,
}: {
  readonly operation: Pick<ApiOperation, "method" | "rpc">;
}) {
  return (
    <span className="w-14 shrink-0 font-mono text-2xs text-muted-foreground">
      {methodWords(operation)}
    </span>
  );
}

/** One query as a hairline row, going to it in the Queries view. */
export function QueryLine({
  projectId,
  query,
}: {
  readonly projectId: string;
  readonly query: {
    readonly id: string;
    readonly name: string;
    readonly operation: string;
    readonly tables: ReadonlyArray<string>;
  };
}) {
  return (
    <li>
      <Link
        to="/projects/$projectId/features/queries/{-$queryId}"
        params={{ projectId, queryId: query.id }}
        className="flex min-h-9 items-center gap-3 py-2 outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:min-h-11"
      >
        <span className="w-14 shrink-0 font-mono text-2xs text-muted-foreground">
          {query.operation}
        </span>
        <span className="max-w-3/4 shrink-0 truncate font-mono text-meta">{query.name}</span>
        <span className="ml-auto min-w-0 truncate font-mono text-2xs text-muted-foreground max-sm:hidden">
          {query.tables.join(", ")}
        </span>
      </Link>
    </li>
  );
}

export function Loading({ words }: { readonly words: string }) {
  return (
    <div role="status" aria-label={words} className="grid gap-3 px-5 py-5">
      {["w-2/5", "w-3/5", "w-1/2"].map((width) => (
        <Skeleton key={width} className={cn("h-5", width)} />
      ))}
    </div>
  );
}

export function LoadFailed({
  error,
  words,
  retry,
}: {
  readonly error: unknown;
  /** "Couldn't load the APIs." */
  readonly words: string;
  readonly retry: () => void;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 px-5 py-5 text-row">
      <p className="min-w-0">{failureWords(error, words)}</p>
      <Button variant="outline" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

/** Nothing catalogued: what the view would hold, and where to make it. */
export function NothingCatalogued({
  projectId,
  noun,
  generating,
}: {
  readonly projectId: string;
  readonly noun: "APIs" | "queries";
  readonly generating: boolean;
}) {
  return (
    <Empty className="mx-auto max-w-md flex-1">
      <EmptyHeader>
        <EmptyTitle>No {noun} yet</EmptyTitle>
        <EmptyDescription>
          {generating
            ? `The map is being generated. Its ${noun} show here as the agent saves them.`
            : noun === "APIs"
              ? "Generate feature map reads the project's API specs and routers, and lists their operations here."
              : "Generate feature map reads the project's database queries, and lists them here."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Link
          to="/projects/$projectId/features"
          params={{ projectId }}
          className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}
        >
          Open the map
        </Link>
      </EmptyContent>
    </Empty>
  );
}

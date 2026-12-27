import { featureHref, type ExternalIssue, type FeatureSpec } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import { BookOpenIcon, ExternalLinkIcon, TicketIcon } from "lucide-react";

import { Overlay } from "#/components/projects/overlay";
import { RichText } from "#/components/session/rich-text";
import { useTRPC } from "#/lib/trpc";

const isHttpUrl = (value: string) => /^https?:\/\//i.test(value.trim());

/** Inline spec bar placed under the feature description (matches Doop V2-1). */
export function SpecStrip({
  specs,
  onViewSpec,
}: {
  specs: readonly FeatureSpec[];
  onViewSpec: (spec: FeatureSpec) => void;
}) {
  if (specs.length === 0) return null;
  return (
    <div className="grid gap-1.5 border-y py-2.5 text-meta">
      {specs.map((spec) => {
        const external = isHttpUrl(spec.path);
        return (
          <div key={spec.path} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <BookOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 text-muted-foreground">Spec</span>
            <span className="font-medium text-foreground">{spec.title}</span>
            <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
              {spec.path}
            </span>
            {external ? (
              <a
                href={spec.path}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-auto inline-flex items-center gap-1 text-info hover:underline"
              >
                Open spec
                <ExternalLinkIcon className="size-3" />
              </a>
            ) : (
              <button
                type="button"
                className="ml-auto text-info hover:underline"
                onClick={() => onViewSpec(spec)}
              >
                View spec
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Sheet dialog displaying a tracked Markdown spec file inline. */
export function SpecViewerDialog({
  projectId,
  repositoryId,
  path,
  originUrl,
  defaultBranch,
  spec,
  onClose,
}: {
  projectId: string;
  /** The project's repository `path` is in; its first when left out. */
  repositoryId?: string | undefined;
  path: string;
  originUrl: string | null;
  defaultBranch: string;
  spec: FeatureSpec;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.projects.projectFile.queryOptions(
      { id: projectId, path, ...(repositoryId === undefined ? {} : { repositoryId }) },
      { retry: false },
    ),
  );
  const externalHref = featureHref(originUrl, defaultBranch, path);

  return (
    <Overlay
      open
      title={spec.title}
      description={spec.path}
      size="lg"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          {externalHref ? (
            <a
              href={externalHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-meta text-info hover:underline"
            >
              Open in repository
              <ExternalLinkIcon className="size-3.5" />
            </a>
          ) : (
            <span />
          )}
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        {query.isPending ? (
          <p role="status" className="py-6 text-muted-foreground">
            Loading spec…
          </p>
        ) : query.isError ? (
          <p role="alert" className="py-4 text-destructive">
            Could not load {spec.path}: {query.error.message}
          </p>
        ) : !query.data.file?.contents ? (
          <p className="py-4 text-muted-foreground">
            {spec.path} was not found as text on {defaultBranch}.
          </p>
        ) : (
          <div className="max-h-[60dvh] overflow-y-auto pr-1">
            <RichText
              text={query.data.file.contents}
              urlTransform={(href, key) =>
                key === "href" ? featureHref(originUrl, defaultBranch, href) : null
              }
            />
          </div>
        )}
      </div>
    </Overlay>
  );
}

const SOURCE_LABEL: Record<ExternalIssue["source"], string> = {
  linear: "Linear",
  jira: "Jira",
  github: "GitHub",
  manual: "Issue",
};

/** Single external issue row matching Mend's hairline RecordLine list rhythm. */
export function ExternalIssueLine({ issue }: { issue: ExternalIssue }) {
  const label = issue.title ? `${issue.key} · ${issue.title}` : issue.key;
  const meta = SOURCE_LABEL[issue.source];
  const content = (
    <>
      <TicketIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0 flex-1">
        <span className="break-words font-medium">{label}</span>
        <span className="text-meta text-muted-foreground">{meta}</span>
      </span>
      {issue.state && (
        <span className="w-28 shrink-0 text-right text-meta text-muted-foreground">
          {issue.state}
        </span>
      )}
      {issue.url && <ExternalLinkIcon className="size-3.5 shrink-0 text-muted-foreground" />}
    </>
  );

  if (issue.url) {
    return (
      <a
        href={issue.url}
        target="_blank"
        rel="noopener noreferrer"
        className="flex min-h-11 w-full items-center gap-3 border-t py-2 text-left hover:bg-muted"
      >
        {content}
      </a>
    );
  }
  return <div className="flex min-h-11 w-full items-center gap-3 border-t py-2">{content}</div>;
}

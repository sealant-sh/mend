import { STANDARD_ACCESS_POLICY_NAME, sharedWorkspaceLine } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";

import {
  enforcementLead,
  type RuleRow,
  revocationWhat,
  ruleRows,
  runtimeNote,
  runtimeWords,
} from "#/lib/access-policies";
import type { SessionDetailDto, WorktreeAccessPolicyDto } from "#/lib/api";
import { observedChecks } from "#/lib/checks";
import { activeComputeNodes } from "#/lib/compute-placement";
import { conversationQuery } from "#/lib/conversation";
import { inboxQuery } from "#/lib/inbox-live";
import {
  acrossToolbar,
  latestAttempt,
  pullRequestLabel,
  type WorktreeLandingDto,
} from "#/lib/land-across";
import { dayOf } from "#/lib/organization";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import {
  baseWords,
  checkWords,
  landingLine,
  landingLineFailed,
  layoutFallbackLine,
  pullRequestOf,
  repositoryRows,
  sessionByline,
  sharedControlWords,
  sharedWithWords,
  untestedWords,
  workspaceServiceRows,
} from "#/lib/session-details";
import { sessionDetailQuery } from "#/lib/session-queries";
import { useTRPC, useTRPCClient } from "#/lib/trpc";
import { useMinute } from "#/lib/use-inbox";

import { EnforcementList } from "../access-policy-parts.tsx";
import { LaunchLog } from "../session/launch-log.tsx";
import { type MoveDialogState, MoveSessionDialog } from "../session/move-session-dialog.tsx";
import { type SessionFacts, useSessionFacts } from "../session/session-facts.ts";
import { SharedControlRow } from "../session/shared-control.tsx";

/** Where the view lives: the session whose sheet it is in, and its workspace. */
interface DetailsPlace {
  readonly sessionId: string;
  readonly worktreeId: string;
  readonly projectId: string;
}

/** Whether a workspace view is registered, so a line can open its tab. */
export type ViewOpens = (viewId: string) => boolean;

/** Checks the view lists by name; the Checks view (route PR 21) holds the rest. */
const CHECKS_SHOWN = 3;

/** The canvas's link: cobalt text, no box (`.dv-a`). A 44px target on a phone. */
const linkClass =
  "rounded-sm font-medium whitespace-nowrap text-ring outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:inline-flex max-lg:min-h-11 max-lg:items-center";

/**
 * The Details view (Doop "Details view", T24, "Session details · shared workspace"): what used to
 * be the right-hand panel and the header's hover, opened as a tab like any other view (ADR 0026).
 * Four groups divided by hairlines: Workspace (worktree, branch, base, pull request), Checks,
 * Services, and Sessions in this workspace (each one's owner, agent and model, status, who steers
 * it, and its build and boot log), plus Repositories when the session holds any beside its
 * worktree. The Checks and Preview views own their detail: this view says one line each and opens
 * their tab when that view is there (`opens`).
 */
export function WorkspaceDetails({
  place,
  opens,
}: {
  readonly place: DetailsPlace;
  readonly opens: ViewOpens;
}) {
  const facts = useSessionFacts(place.sessionId);
  const sessionsHeading = useRef<HTMLHeadingElement>(null);
  const workspace = useWorkspaceSessions(place, facts);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-[680px] px-7 pt-1 pb-6 text-row tabular-nums max-lg:px-4">
        <WorkspaceGroup
          facts={facts}
          place={place}
          opens={opens}
          sessionsInWorkspace={workspace.rows.length}
          onShowSessions={() => sessionsHeading.current?.focus()}
        />
        <AccessPolicyGroup worktreeId={place.worktreeId} projectId={place.projectId} />
        <ChecksGroup sessionId={place.sessionId} opens={opens} />
        <ServicesGroup place={place} opens={opens} sessionIds={workspace.ids} />
        <RepositoriesGroup facts={facts} />
        <Group title="Sessions in this workspace" headingRef={sessionsHeading}>
          {workspace.rows.map((row) => (
            <div key={row.id} className="grid gap-px py-2 [&+&]:border-t">
              <p className="font-medium">{row.title}</p>
              <p className="text-meta text-muted-foreground">{row.byline}</p>
              {row.id === facts.session.id ? (
                <SharedControlRow facts={facts} />
              ) : (
                <p className="text-meta text-muted-foreground">{row.control}</p>
              )}
              <LaunchLog sessionId={row.id} starting={row.starting} />
            </div>
          ))}
        </Group>
      </div>
    </div>
  );
}

/**
 * One group: its heading over its rows, a hairline above every group but the first. Also the
 * Workspace group in How Mend fits together's pictures.
 */
export function Group({
  title,
  headingRef,
  children,
}: {
  readonly title: string;
  readonly headingRef?: React.Ref<HTMLHeadingElement>;
  readonly children: ReactNode;
}) {
  return (
    <section className="border-t py-[18px] first:border-t-0" aria-label={title}>
      <h3 ref={headingRef} tabIndex={-1} className="mb-2.5 font-semibold outline-none">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** A label and its value: a 136px label column beside the value. */
export function Row({
  label,
  mono = false,
  children,
}: {
  readonly label: ReactNode;
  /** The label is a name in mono (a Service's), not a muted word. */
  readonly mono?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[136px_minmax(0,1fr)] items-baseline gap-3 max-lg:grid-cols-[120px_minmax(0,1fr)]">
      <dt
        className={cn(
          "min-w-0",
          mono ? "font-mono text-meta wrap-anywhere" : "text-muted-foreground",
        )}
      >
        {label}
      </dt>
      <dd className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">{children}</dd>
    </div>
  );
}

export function Mono({ children }: { readonly children: ReactNode }) {
  return <span className="font-mono text-meta wrap-anywhere">{children}</span>;
}

/** A line under a value: muted, wrapping. */
function Note({
  children,
  danger = false,
}: {
  readonly children: ReactNode;
  readonly danger?: boolean;
}) {
  return (
    <span
      className={cn(
        "basis-full text-meta wrap-anywhere",
        danger ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** A read that hasn't answered: "Reading…", or that it didn't load, with Try again. */
function Unread({
  failed,
  onRetry,
  retrying,
}: {
  readonly failed: boolean;
  readonly onRetry: () => void;
  readonly retrying: boolean;
}) {
  if (!failed)
    return (
      <span role="status" className="text-muted-foreground">
        Reading…
      </span>
    );
  return (
    <span className="flex flex-wrap items-baseline gap-x-3">
      <span role="alert" className="text-muted-foreground">
        This didn't load.
      </span>
      <button type="button" className={linkClass} disabled={retrying} onClick={onRetry}>
        {retrying ? "Trying again…" : "Try again"}
      </button>
    </span>
  );
}

/** A view's tab opened through its address, which focuses the tab or adds it to the sheet. */
function ViewLink({
  sessionId,
  view,
  hash,
  children,
}: {
  readonly sessionId: string;
  readonly view: string;
  readonly hash?: string;
  readonly children: ReactNode;
}) {
  return (
    <Link
      to="/sessions/$sessionId/$view"
      params={{ sessionId, view }}
      {...(hash === undefined ? {} : { hash })}
      className={linkClass}
    >
      {children}
    </Link>
  );
}

/** The sessions in the workspace, as their lines read, the page's own among them. */
const useWorkspaceSessions = (place: DetailsPlace, facts: SessionFacts) => {
  const trpc = useTRPC();
  const inbox = useQuery({
    ...inboxQuery(trpc),
    select: (rows) => rows.filter((row) => row.session.worktreeId === place.worktreeId),
  });
  const listed = inbox.isPending || inbox.isError ? [] : inbox.data;
  const sessions = [
    ...listed.map((row) => ({ title: row.title, session: row.session })),
    // The page's own session is in the workspace even before (or without) its inbox row.
    ...(listed.some((row) => row.session.id === facts.session.id)
      ? []
      : [{ title: facts.title, session: facts.session }]),
  ];
  // The model and effort each recorded are in its detail, read once and kept (the inbox row has
  // neither): until it answers, the line goes without them.
  const details = useQueries({
    queries: sessions.map(({ session }) => ({
      ...sessionDetailQuery(trpc, session.id),
      select: (read: SessionDetailDto) => read.session,
    })),
  });
  const rows = sessions.map(({ title, session }, index) => {
    const read = details[index];
    const detail = read === undefined || read.isPending || read.isError ? null : read.data;
    return {
      id: session.id,
      title,
      byline: sessionByline({ ...session, ...detail }, facts.viewerId, facts.nameOf),
      control: sharedControlWords(session, facts.viewerId, facts.nameOf),
      starting: session.status === "starting",
    };
  });
  return { rows, ids: new Set(rows.map((row) => row.id)) };
};

function WorkspaceGroup({
  facts,
  place,
  opens,
  sessionsInWorkspace,
  onShowSessions,
}: {
  readonly facts: SessionFacts;
  readonly place: DetailsPlace;
  readonly opens: ViewOpens;
  readonly sessionsInWorkspace: number;
  readonly onShowSessions: () => void;
}) {
  const [moveDialog, setMoveDialog] = useState<MoveDialogState>({ open: false, target: null });
  const { session } = facts;
  const trpc = useTRPC();
  const isOwnerRunningOnServer =
    facts.detail.control.own &&
    session.status === "running" &&
    session.sealantWorkspaceId !== null &&
    session.executorNodeId === null;
  const nodesRead = useQuery({
    ...trpc.nodes.list.queryOptions(),
    enabled: isOwnerRunningOnServer,
  });
  const hasPairedComputers =
    !nodesRead.isPending && !nodesRead.isError && activeComputeNodes(nodesRead.data).length > 0;
  const canMove =
    facts.detail.control.own &&
    session.status === "running" &&
    session.sealantWorkspaceId !== null &&
    (session.executorNodeId !== null || hasPairedComputers);
  const computeName =
    session.executorNodeId === null
      ? "Server"
      : (session.executorNodeName ?? session.executorNodeId);
  const now = useMinute();
  const landings = useQuery(trpc.landings.forSession.queryOptions({ id: session.id }));
  // A handed-off worktree says where it came from (`handoff-row`): the project's worktree holds it.
  const handoff = useQuery(
    trpc.projects.detail.queryOptions(
      { id: place.projectId },
      {
        select: (project) =>
          project.worktrees.find((worktree) => worktree.id === place.worktreeId)?.handoff
            ?.machine ?? null,
      },
    ),
  );
  const handedOffFrom = handoff.isPending || handoff.isError ? null : handoff.data;
  // Where its workspaces run: pinned when the worktree was made, the same for every session in it.
  const runtime = useQuery(
    trpc.projects.detail.queryOptions(
      { id: place.projectId },
      {
        select: (project) =>
          project.worktrees.find((worktree) => worktree.id === place.worktreeId)?.sessionRuntime ??
          null,
      },
    ),
  );
  const shared = sharedWithWords(sessionsInWorkspace);
  // Another person's process live in this workspace (`shared-workspace-line`), and why it runs
  // everyone on one home when an image or runtime forced it (`layout-fallback`).
  const sharing = sharedWorkspaceLine(session.livePeople, facts.viewerId);
  const fallback = layoutFallbackLine(session.summary);
  return (
    <Group title="Workspace">
      <dl className="grid gap-2">
        <Row label="Worktree">
          <Mono>{facts.worktreeName}</Mono>
          {shared === null ? null : (
            <button type="button" className={linkClass} onClick={onShowSessions}>
              {shared}
            </button>
          )}
          {handedOffFrom === null ? null : <Note>handed off from {handedOffFrom}</Note>}
          {sharing === null ? null : <Note>{sharing}</Note>}
          {fallback === null ? null : <Note>{fallback}</Note>}
        </Row>
        <Row label="Runtime">
          {runtime.isPending || runtime.isError ? (
            <Unread
              failed={runtime.isError}
              retrying={runtime.isFetching}
              onRetry={() => void runtime.refetch()}
            />
          ) : (
            <>
              <span>{runtimeWords(runtime.data)}</span>
              {runtimeNote(runtime.data) === null ? null : <Note>{runtimeNote(runtime.data)}</Note>}
            </>
          )}
        </Row>
        <Row label="Compute">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span>{computeName}</span>
            {session.executorNodeRuntime === null ? null : (
              <Mono>{session.executorNodeRuntime}</Mono>
            )}
            {canMove ? (
              <button
                type="button"
                className={linkClass}
                onClick={() =>
                  setMoveDialog({
                    open: true,
                    target: {
                      sessionId: session.id,
                      title: session.label ?? facts.worktreeName,
                      currentNodeId: session.executorNodeId,
                      currentNodeName: session.executorNodeName,
                      currentRuntime: session.executorNodeRuntime,
                    },
                  })
                }
              >
                {session.executorNodeId === null ? "Move to computer…" : "Move to server…"}
              </button>
            ) : null}
          </span>
        </Row>
        <Row label="Branch">
          <Mono>{session.branch}</Mono>
        </Row>
        <Row label="Base">
          <Mono>{baseWords(session)}</Mono>
        </Row>
        <Row label="Pull request">
          {landings.isPending || landings.isError ? (
            <Unread
              failed={landings.isError}
              retrying={landings.isFetching}
              onRetry={() => void landings.refetch()}
            />
          ) : (
            <PullRequestValue
              sessionId={session.id}
              view={landings.data}
              now={now}
              canOpenChange={opens("change")}
            />
          )}
        </Row>
      </dl>
      <MoveSessionDialog
        state={moveDialog}
        onOpenChange={(next) => setMoveDialog((current) => ({ ...current, open: next }))}
      />
    </Group>
  );
}

/**
 * The change's pull request and its state, a link to it on GitHub; with none, "None yet" and the
 * owner's Land… (the Change view's Land panel). Under it, the latest landing fact
 * (`land-session-line`).
 */
function PullRequestValue({
  sessionId,
  view,
  now,
  canOpenChange,
}: {
  readonly sessionId: string;
  readonly view: {
    readonly land: boolean;
    readonly landings: Parameters<typeof pullRequestOf>[0];
    readonly facts: Parameters<typeof landingLine>[0];
    readonly worktree?: WorktreeLandingDto;
  };
  readonly now: Date;
  readonly canOpenChange: boolean;
}) {
  if (view.worktree !== undefined)
    return (
      <AcrossValue
        sessionId={sessionId}
        worktree={view.worktree}
        canLand={view.land && canOpenChange}
      />
    );
  const pullRequest = pullRequestOf(view.landings);
  const line = landingLine(view.facts, now);
  return (
    <>
      {pullRequest === null ? (
        <span>None yet</span>
      ) : (
        <a href={pullRequest.url} target="_blank" rel="noreferrer" className={linkClass}>
          {pullRequest.words}
        </a>
      )}
      {pullRequest === null && view.land && canOpenChange ? (
        <ViewLink sessionId={sessionId} view="change" hash="land">
          Land…
        </ViewLink>
      ) : null}
      {line === null ? null : <Note danger={landingLineFailed(view.facts)}>{line}</Note>}
    </>
  );
}

/** Each repository's pull request, and how the last landing of the worktree went. */
function AcrossValue({
  sessionId,
  worktree,
  canLand,
}: {
  readonly sessionId: string;
  readonly worktree: WorktreeLandingDto;
  readonly canLand: boolean;
}) {
  const { pullRequests } = acrossToolbar(worktree, canLand);
  const last = latestAttempt(worktree.repositories);
  return (
    <>
      {pullRequests.length === 0 ? <span>None yet</span> : null}
      {pullRequests.map((pullRequest) => (
        <a
          key={pullRequest.url}
          href={pullRequest.url}
          target="_blank"
          rel="noreferrer"
          className={linkClass}
        >
          {pullRequestLabel(pullRequest)}
        </a>
      ))}
      {pullRequests.length === 0 && canLand ? (
        <ViewLink sessionId={sessionId} view="change" hash="land">
          Land…
        </ViewLink>
      ) : null}
      {last === null ? null : <Note danger={last.failed}>{last.sentence}</Note>}
    </>
  );
}

/**
 * The checks the agent ran, as the record shows them (the commands that read as a test,
 * typecheck, lint or build), newest first, and the edits made since. The Checks view holds every
 * run; "View checks" opens it once it is there.
 */
function ChecksGroup({
  sessionId,
  opens,
}: {
  readonly sessionId: string;
  readonly opens: ViewOpens;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const now = useMinute();
  const conversation = useInfiniteQuery(conversationQuery(trpc, client, sessionId));
  const link = opens("checks") ? (
    <ViewLink sessionId={sessionId} view="checks">
      View checks
    </ViewLink>
  ) : null;
  if (conversation.isPending || conversation.isError)
    return (
      <Group title="Checks">
        <Unread
          failed={conversation.isError}
          retrying={conversation.isFetching}
          onRetry={() => void conversation.refetch()}
        />
      </Group>
    );
  const items = conversation.data.pages.flatMap((page) => page.items);
  const checks = observedChecks(items);
  const untested = untestedWords(
    items.filter((item) => item.kind === "file-change").map((item) => ({ at: item.updatedAt })),
    checks,
  );
  return (
    <Group title="Checks">
      {checks.length === 0 ? (
        <p className="flex flex-wrap items-baseline gap-x-3 text-muted-foreground">
          No test, typecheck, lint or build seen in the record.
          {link}
        </p>
      ) : (
        <dl className="grid gap-2">
          {checks.slice(0, CHECKS_SHOWN).map((check) => (
            <Row key={check.command} label={check.command} mono>
              <span>{checkWords(check, now)}</span>
            </Row>
          ))}
          {checks.length > CHECKS_SHOWN || link !== null ? (
            <Row label="">
              {checks.length > CHECKS_SHOWN ? (
                <span className="text-muted-foreground">
                  and {checks.length - CHECKS_SHOWN} more
                </span>
              ) : null}
              {link}
            </Row>
          ) : null}
        </dl>
      )}
      {untested === null ? null : <p className="mt-2.5 font-medium">{untested}</p>}
    </Group>
  );
}

/**
 * The Services running in the workspace, each with what Mend observed of its port and Preview
 * once the Preview view is there, then the worktree's resources as the server words them.
 */
function ServicesGroup({
  place,
  opens,
  sessionIds,
}: {
  readonly place: DetailsPlace;
  readonly opens: ViewOpens;
  readonly sessionIds: ReadonlySet<string>;
}) {
  const trpc = useTRPC();
  const services = useQuery(trpc.services.list.queryOptions({ all: true }));
  // The read can restore a capture or exec into the workspace: it never holds the view back.
  const resources = useQuery(trpc.sessions.resourceStatus.queryOptions({ id: place.sessionId }));
  const preview = opens("preview");
  const rows =
    services.isPending || services.isError ? [] : workspaceServiceRows(services.data, sessionIds);
  const resourceLines = resources.isPending || resources.isError ? [] : resources.data;
  return (
    <Group title="Services">
      {services.isPending || services.isError ? (
        <Unread
          failed={services.isError}
          retrying={services.isFetching}
          onRetry={() => void services.refetch()}
        />
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground">No Service running.</p>
      ) : (
        <dl className="grid gap-2">
          {rows.map((row) => (
            <Row key={row.id} label={row.name} mono>
              <span>{row.state}</span>
              {preview ? (
                <ViewLink sessionId={place.sessionId} view="preview">
                  Preview
                </ViewLink>
              ) : null}
            </Row>
          ))}
        </dl>
      )}
      {resourceLines.length === 0 ? null : (
        <ul className="mt-2.5 grid gap-1 font-mono text-meta wrap-anywhere">
          {resourceLines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </Group>
  );
}

/** The repositories the session holds beside its worktree (docs/adr/0011); none, no group. */
function RepositoriesGroup({ facts }: { readonly facts: SessionFacts }) {
  const rows = repositoryRows(facts.detail.repositories);
  if (rows.length === 0) return null;
  return (
    <Group title="Repositories">
      <dl className="grid gap-2">
        {rows.map((row) => (
          <Row key={row.path} label={row.path} mono>
            <Note danger={row.failed}>{row.line}</Note>
            {row.changeId === null ? null : (
              <Link
                to="/changes/$changeId"
                params={{ changeId: row.changeId }}
                className={linkClass}
              >
                Review its change
              </Link>
            )}
          </Row>
        ))}
      </dl>
    </Group>
  );
}

type Applied = Extract<
  Awaited<ReturnType<ReturnType<typeof useApply>["mutateAsync"]>>,
  { readonly ok: true }
>["result"];

const useApply = () => {
  const trpc = useTRPC();
  return useMutation(trpc.accessPolicies.applyUpdated.mutationOptions());
};

/** The pin's name and revision, or Standard for a worktree from before Access policies. */
const pinLine = (view: WorktreeAccessPolicyDto): string =>
  view.pin === null
    ? `${STANDARD_ACCESS_POLICY_NAME}. This worktree is from before Access policies.`
    : `${view.pin.source.name}, revision ${view.pin.source.revision}, pinned ${dayOf(view.pin.pinnedAt)}`;

/** A rule's value and its list, as a Details row. */
function RuleValue({ row }: { readonly row: RuleRow }) {
  return (
    <>
      <span>{row.value}</span>
      {row.list.length === 0 ? null : (
        <span className="grid basis-full gap-0.5">
          {row.list.map((item) => (
            <Mono key={item}>{item}</Mono>
          ))}
        </span>
      )}
    </>
  );
}

/**
 * The worktree's Access policy in its Details (agent-home `workspace-isolation-architecture.md`
 * §7.3, §8.2): the rules it pinned when it was made, what it may use now once revocations are taken
 * off, and those revocations. When the project's own policy reads differently, "Apply updated
 * policy" re-pins it and pushes the rules to each running workspace; a refusal is shown as the
 * server words it (stop the sessions, apply, then start one), and each workspace's answer after.
 */
export function AccessPolicyGroup({
  worktreeId,
  projectId,
}: {
  readonly worktreeId: string;
  readonly projectId: string;
}) {
  const trpc = useTRPC();
  const view = useQuery(trpc.accessPolicies.worktree.queryOptions({ id: worktreeId }));
  if (view.isPending || view.isError)
    return (
      <Group title="Access policy">
        {view.isPending ? (
          <span role="status" className="text-muted-foreground">
            Reading…
          </span>
        ) : (
          <span role="alert" className="text-muted-foreground">
            This didn't load. {failureWords(view.error, "")}
          </span>
        )}
      </Group>
    );
  return <PolicyGroupBody view={view.data} worktreeId={worktreeId} projectId={projectId} />;
}

function PolicyGroupBody({
  view,
  worktreeId,
  projectId,
}: {
  readonly view: WorktreeAccessPolicyDto;
  readonly worktreeId: string;
  readonly projectId: string;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const apply = useApply();
  const [refusal, setRefusal] = useState<string | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);
  const rows = ruleRows(view.effective);
  const run = async () => {
    setRefusal(null);
    setApplied(null);
    const outcome = await apply.mutateAsync({ id: worktreeId });
    if (!outcome.ok) {
      setRefusal(outcome.message);
      return;
    }
    setApplied(outcome.result);
    await Promise.all([
      queryClient.invalidateQueries(trpc.accessPolicies.worktree.queryFilter({ id: worktreeId })),
      queryClient.invalidateQueries(trpc.projects.detail.queryFilter({ id: projectId })),
    ]);
  };
  return (
    <Group title="Access policy">
      <dl className="grid gap-2">
        <Row label="Pinned">
          <span>{pinLine(view)}</span>
        </Row>
        {rows.map((row) => (
          <Row key={row.label} label={row.label}>
            <RuleValue row={row} />
          </Row>
        ))}
        {view.revocations.length === 0 ? null : (
          <Row label="Revoked">
            <span className="grid basis-full gap-0.5">
              {view.revocations.map((revocation) => (
                <span key={revocation.id}>{revocationWhat(revocation)}</span>
              ))}
            </span>
            <span className="basis-full text-meta text-muted-foreground">
              An owner revoked these. They win over the pinned rules above, which already leave them
              out.
            </span>
          </Row>
        )}
      </dl>
      {view.projectPolicyDiffers || applied !== null || refusal !== null ? (
        <div className="mt-3 grid gap-2">
          {view.projectPolicyDiffers ? (
            <p className="text-pretty text-muted-foreground">
              The project&apos;s policy changed since this worktree pinned its rules. Applying it
              re-pins this worktree and tells each running workspace.
            </p>
          ) : null}
          {view.projectPolicyDiffers ? (
            <div>
              <Button
                type="button"
                variant="outline"
                size={phone ? "touch" : "sm"}
                disabled={apply.isPending}
                onClick={() => void run().catch(() => undefined)}
              >
                {apply.isPending ? "Applying…" : "Apply updated policy"}
              </Button>
            </div>
          ) : null}
          {refusal === null ? null : (
            <p role="alert" className="text-pretty text-destructive">
              Not applied. {refusal}
            </p>
          )}
          {apply.error === null ? null : (
            <p role="alert" className="text-pretty text-destructive">
              Not applied. {failureWords(apply.error, "Mend didn't answer. Try again.")}
            </p>
          )}
          {applied === null ? null : (
            <div role="status" className="grid gap-1.5">
              <p>
                Applied {applied.pin.source.name}, revision {applied.pin.source.revision}.{" "}
                {enforcementLead(applied.workspaces.length, "applied")}
              </p>
              {applied.workspaces.length === 0 ? null : (
                <EnforcementList workspaces={applied.workspaces} />
              )}
            </div>
          )}
        </div>
      ) : null}
    </Group>
  );
}

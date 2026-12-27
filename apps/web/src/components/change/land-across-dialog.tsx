import type { IssueRelation } from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { Checkbox } from "@mend/ui/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";

import { checkGitHub, type SessionDetailDto, type SessionInboxRowDto } from "#/lib/api";
import {
  isPicked,
  landAcrossLabel,
  landAgainLabel,
  landedWords,
  landWorktreeRequestOf,
  lastProblem,
  mergeResults,
  opensNoPullRequest,
  problemWords,
  pullRequestLabel,
  RELATION_WORDS,
  type RepositoryDraft,
  type RepositoryDrafts,
  type RepositoryLandingDto,
  type RepositoryResultDto,
  resultReference,
  resultSentence,
  rowOutcome,
  shownRelations,
  standingOf,
  wentThrough,
  type WorktreeLandingDto,
} from "#/lib/land-across";
import { useLandDraft } from "#/lib/land-draft";
import { defaultPullRequestTitle, stillEditing } from "#/lib/landing";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";

/**
 * Landing a worktree of several repositories (docs/adr/0032; Doop "Flow 4a · Land dialog" and "Flow
 * 4b · Land result, one failed"): a row for each repository with what landing it does, one title
 * for them all, and how each pull request names the worktree's issue. Each lands on its own; when
 * one doesn't, the dialog stays on the result and offers only that one again. Someone who doesn't
 * own the change reads the rows.
 */

interface AcrossPlace {
  readonly worktree: WorktreeLandingDto;
  /** Whether the viewer owns the change, and so may land it. */
  readonly owner: boolean;
  readonly detail: SessionDetailDto;
  readonly sessions: ReadonlyArray<SessionInboxRowDto>;
}

const RELATIONS: ReadonlyArray<IssueRelation> = ["fixes", "part-of", "none"];

const relationOf = (value: string): IssueRelation =>
  RELATIONS.find((relation) => relation === value) ?? "none";

const LAND_WORDS =
  "Pushes each branch and opens a pull request into its base. Each repository lands on its own: if one fails, the others still land.";

export function LandAcrossDialog({
  open,
  onClose,
  ...place
}: AcrossPlace & { readonly open: boolean; readonly onClose: () => void }) {
  // What landing here came to, until the dialog closes; the record says it after that.
  const [results, setResults] = useState<ReadonlyArray<RepositoryResultDto>>([]);
  const close = () => {
    setResults([]);
    onClose();
  };
  const lands = place.worktree.repositories.some((each) => standingOf(each) === "lands");
  return (
    <Overlay
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      size="lg"
      title={`Land ${place.worktree.name}`}
      description={
        results.length > 0
          ? resultSentence(results)
          : !place.owner
            ? "What each repository landed. Only the change's owner lands it."
            : lands
              ? LAND_WORDS
              : "Everything in this worktree has landed."
      }
      footer={null}
    >
      {open ? (
        <AcrossBody {...place} results={results} setResults={setResults} onClose={close} />
      ) : null}
    </Overlay>
  );
}

/** The dialog's lines, and its buttons at its foot. */
function Foot({ children }: { readonly children: ReactNode }) {
  const phone = usePhone();
  return (
    <div
      className={cn(
        "flex justify-end gap-2.5 pt-1",
        // On a phone the buttons stay at the sheet's foot while its body scrolls.
        phone && "sticky -bottom-4 -mx-5 -mb-4 border-t bg-popover px-5 pt-3 pb-4 *:flex-1",
      )}
    >
      {children}
    </div>
  );
}

function AcrossBody({
  worktree,
  owner,
  detail,
  sessions,
  results,
  setResults,
  onClose,
}: AcrossPlace & {
  readonly results: ReadonlyArray<RepositoryResultDto>;
  readonly setResults: (results: ReadonlyArray<RepositoryResultDto>) => void;
  readonly onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const touch = usePhone() ? "touch" : "default";
  const ids = useId();
  const viewer = useSuspenseQuery(signedInOptions(trpc)).data;
  const { draft, setDraft, clear } = useLandDraft(
    `land.${viewer.userId}.${worktree.repositories[0]?.changeId ?? ""}`,
  );
  const [drafts, setDrafts] = useState<RepositoryDrafts>({});
  const set = (changeId: string, next: RepositoryDraft) =>
    setDrafts((before) => ({ ...before, [changeId]: { ...before[changeId], ...next } }));

  const refreshAll = () =>
    Promise.all([
      queryClient.invalidateQueries(trpc.landings.pathFilter()),
      queryClient.invalidateQueries(trpc.sessions.pathFilter()),
    ]);
  const land = useMutation(
    trpc.landings.landWorktree.mutationOptions({
      onSuccess: (report) => {
        const all = mergeResults(results, report.repositories);
        if (!all.every(wentThrough)) return setResults(all);
        clear();
        toast.add({ description: resultSentence(all), priority: "low" });
        onClose();
      },
      onSettled: () => void refreshAll(),
    }),
  );
  const github = worktree.repositories.filter((each) => each.pullRequest.available);
  const check = useMutation({
    mutationFn: async () => {
      for (const { changeId } of github) await checkGitHub(changeId);
    },
    onSettled: () => void refreshAll(),
  });

  const startTitle = defaultPullRequestTitle({
    label: detail.session.label,
    id: detail.session.id,
  });
  const title = draft.title ?? startTitle;
  const picked = worktree.repositories.filter((each) => isPicked(each, drafts));
  const relations = shownRelations(worktree, drafts);
  const request = landWorktreeRequestOf({ worktree, drafts, title, startTitle });
  const failed = results.filter((result) => !wentThrough(result));
  const lands = worktree.repositories.some((each) => standingOf(each) === "lands");
  const landings = (repositories: typeof request.repositories) =>
    land.mutate({ id: detail.session.id, request: { ...request, repositories } });

  const problem = land.isError ? (
    <InlineAlert size={touch} title="Mend didn't land the worktree.">
      {failureWords(land.error, "Mend didn't answer. Try again.")}
    </InlineAlert>
  ) : null;

  if (results.length > 0)
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {problem}
        <ul className="min-w-0 border-t" aria-label="What landed">
          {results.map((result) => (
            <ResultRow key={result.changeId} result={result} />
          ))}
        </ul>
        <Foot>
          <Button type="button" variant="outline" size={touch} onClick={onClose}>
            Close
          </Button>
          <Button
            type="button"
            size={touch}
            disabled={land.isPending}
            onClick={() =>
              landings(
                failed.map(({ changeId }) => ({
                  changeId,
                  title: drafts[changeId]?.title ?? null,
                  relation: drafts[changeId]?.relation ?? null,
                })),
              )
            }
          >
            {land.isPending ? "Landing…" : landAgainLabel(failed.map(({ name }) => name))}
          </Button>
        </Foot>
      </div>
    );

  const editing = stillEditing(sessions, detail.session.id, viewer.userId);
  const updates = picked.some((each) => rowOutcome(each).startsWith("Updates"));
  const names = picked.some((each) => opensNoPullRequest(each) === null);
  return (
    <form
      className="flex min-w-0 flex-col gap-4.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!land.isPending && picked.length > 0) landings(request.repositories);
      }}
    >
      {problem}
      {owner && lands && names ? (
        <Field>
          <FieldLabel htmlFor={`${ids}-title`}>Pull request title</FieldLabel>
          <Input
            id={`${ids}-title`}
            value={title}
            disabled={land.isPending}
            className={touch === "touch" ? "h-11" : "h-9"}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
          {updates ? (
            <FieldDescription>
              A pull request that is already open keeps its title unless you change it here.
            </FieldDescription>
          ) : null}
        </Field>
      ) : null}
      <ul className="min-w-0 border-t" aria-label="Repositories">
        {worktree.repositories.map((repository) => (
          <RepositoryRow
            key={repository.changeId}
            repository={repository}
            issue={worktree.issue}
            relation={relations.get(repository.changeId) ?? null}
            draft={drafts[repository.changeId] ?? {}}
            picked={isPicked(repository, drafts)}
            editable={owner && !land.isPending}
            sharedTitle={title}
            onDraft={(next) => set(repository.changeId, next)}
          />
        ))}
      </ul>
      {owner
        ? editing.map((each) => (
            <section
              key={each.sessionId}
              className="flex flex-col gap-1 border-t pt-4"
              aria-label={each.heading}
            >
              <h3 className="text-lead font-semibold">{each.heading}</h3>
              <p className="text-row text-muted-foreground">{each.body}</p>
            </section>
          ))
        : null}
      {owner && lands && names ? (
        <InlineAlert tone="info" size={touch}>
          Each body ends with “Also in this worktree:” and links to the other pull requests. Mend
          updates that line when a new sibling pull request opens.
        </InlineAlert>
      ) : null}
      {owner && github.length > 0 ? (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <Button
            type="button"
            variant="link"
            size="sm"
            disabled={check.isPending}
            title="Ask GitHub, as you, for each repository's pull request and its state now; Mend doesn't poll it"
            onClick={() => check.mutate()}
          >
            {check.isPending ? "Checking GitHub…" : "Check GitHub"}
          </Button>
          {check.isError ? (
            <p role="alert" className="text-row text-destructive">
              {failureWords(check.error, "GitHub didn't answer. Try again.")}
            </p>
          ) : null}
        </div>
      ) : null}
      <Foot>
        {owner && lands ? (
          <>
            <Button
              type="button"
              variant="outline"
              size={touch}
              disabled={land.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" size={touch} disabled={land.isPending || picked.length === 0}>
              {land.isPending ? "Landing…" : landAcrossLabel(picked.map(({ name }) => name))}
            </Button>
          </>
        ) : (
          <Button type="button" size={touch} onClick={onClose}>
            Close
          </Button>
        )}
      </Foot>
    </form>
  );
}

const ROW = "grid gap-x-3 border-b py-3 text-row last:border-b-0";
const REFERENCE = "ml-2 font-mono text-meta text-muted-foreground wrap-anywhere";
const DETAIL = "text-control text-muted-foreground";

/** One repository: whether it lands, where its branch goes, and what its pull request will say. */
function RepositoryRow({
  repository,
  issue,
  relation,
  draft,
  picked,
  editable,
  sharedTitle,
  onDraft,
}: {
  readonly repository: RepositoryLandingDto;
  readonly issue: string | null;
  readonly relation: IssueRelation | null;
  readonly draft: RepositoryDraft;
  readonly picked: boolean;
  readonly editable: boolean;
  readonly sharedTitle: string;
  readonly onDraft: (next: RepositoryDraft) => void;
}) {
  const id = useId();
  const standing = standingOf(repository);
  const { name, branch, base, change } = repository;
  const why = opensNoPullRequest(repository);
  const problem = lastProblem(repository);
  const pullRequest = repository.landings.find((each) => each.pullRequest !== null)?.pullRequest;
  const lands = standing === "lands";
  return (
    <li className={cn(ROW, "grid-cols-[20px_minmax(0,1fr)_auto]")}>
      <Checkbox
        id={id}
        className="mt-0.5"
        checked={picked}
        disabled={!lands || !editable}
        onCheckedChange={(on) => onDraft({ picked: on })}
      />
      <div className={cn("flex min-w-0 flex-col gap-0.5", !lands && "opacity-62")}>
        <label htmlFor={id} className="min-w-0">
          <span className="font-medium">{name}</span>
          <span className={REFERENCE}>
            {branch} → {base}
          </span>
        </label>
        <div className={cn(DETAIL, "flex flex-wrap items-center gap-x-1.5 gap-y-1")}>
          {change === null ? (
            <span>The change couldn't be counted</span>
          ) : change.files === 0 ? (
            <span>No changes</span>
          ) : (
            <span>
              {change.files === 1 ? "1 file" : `${change.files} files`} ·{" "}
              <span className="font-mono text-meta text-success">+{change.additions}</span>{" "}
              <span className="font-mono text-meta text-destructive">−{change.deletions}</span>
            </span>
          )}
          {!lands || why === null ? null : <span>· {why}</span>}
          {picked && issue !== null && relation !== null ? (
            <>
              <span aria-hidden>·</span>
              <NativeSelect
                size="sm"
                className="max-lg:w-full"
                aria-label={`How ${name}'s pull request names ${issue}`}
                value={relation}
                disabled={!editable}
                onChange={(event) => onDraft({ relation: relationOf(event.target.value) })}
              >
                {RELATIONS.map((each) => (
                  <option key={each} value={each}>
                    {RELATION_WORDS[each](issue)}
                  </option>
                ))}
              </NativeSelect>
            </>
          ) : null}
          {picked && why === null && editable && draft.title === undefined ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              aria-label={`Give ${name} its own title`}
              onClick={() => onDraft({ title: sharedTitle })}
            >
              Own title
            </Button>
          ) : null}
        </div>
        {picked && draft.title !== undefined ? (
          <Input
            aria-label={`${name}'s pull request title`}
            value={draft.title}
            disabled={!editable}
            className="mt-1.5 h-9 max-lg:h-11"
            onChange={(event) => onDraft({ title: event.target.value })}
          />
        ) : null}
        {lands && problem !== null ? (
          <p className="mt-0.5 text-control text-destructive">Last time: {problem}</p>
        ) : null}
      </div>
      <span className={cn("pt-px whitespace-nowrap", DETAIL, !lands && "opacity-62")}>
        {pullRequest === undefined || pullRequest === null ? (
          rowOutcome(repository)
        ) : (
          <a
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            title={pullRequestLabel({ ...pullRequest, repository: name })}
            className="text-info hover:underline"
          >
            {rowOutcome(repository)}
          </a>
        )}
      </span>
    </li>
  );
}

/** How one repository's landing went. */
function ResultRow({ result }: { readonly result: RepositoryResultDto }) {
  const landing = result.report?.landing ?? null;
  const landed = wentThrough(result);
  const url = landing?.pullRequest?.url;
  return (
    <li className={cn(ROW, "grid-cols-[minmax(0,1fr)_auto] gap-x-4")}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span>
          <span className="font-medium">{result.name}</span>
          {url === undefined ? (
            <span className={REFERENCE}>{resultReference(result)}</span>
          ) : (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className={cn(REFERENCE, "hover:underline")}
            >
              {resultReference(result)}
            </a>
          )}
        </span>
        <span className={DETAIL}>
          {landing === null ? (
            (result.notStarted ?? "It didn't start.")
          ) : landed ? (
            <>
              Pushed{" "}
              <span className="font-mono text-meta text-foreground">
                {landing.pushedSha?.slice(0, 7)}
              </span>
              {landedWords(result)}
            </>
          ) : (
            problemWords(landing)
          )}
        </span>
      </div>
      <span
        className={cn(
          "pt-px whitespace-nowrap text-control",
          landed ? "text-muted-foreground" : "text-destructive",
        )}
      >
        {landed ? "Landed" : "Failed"}
      </span>
    </li>
  );
}

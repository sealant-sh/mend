import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { keepPreviousData, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { answerGit, exportWork, listSaves } from "#/api/routes.ts";
import { DiscardControl, RecoverChoices } from "#/components/saves-actions.tsx";
import { repositoriesText } from "#/lib/address.ts";
import { failureOf, projectsQuery, read } from "#/lib/queries.ts";
import { anyExporting, bytes, chainName, type ExportRefusal, exporting, exportPartGoing, exportPartState, exportRefusal, exportWords, headline, idleWords, kindWords, keptBehind, leftBehind, discardableOf, machineOf, machineWords, placeOf, type Stale, secsAgo, tellAgent } from "#/lib/saves.ts";
import { focusAfterGone, focusLost } from "#/lib/focus.ts";
import { failureWords, sentence } from "#/lib/words.ts";

/**
 * A session's saves, on its Saves tab: first whether its work is safe, in a sentence; then what
 * the idle stop does, a restore that goes or failed, the work left on other machines and its
 * export as a branch; and, folded away while all is well, what each part of the saves holds and
 * what they take in the store. Read again on a save's or a workspace's event, or when the
 * session's save moves on in the inbox's feed.
 */

const EXPORT_POLL_MS = 5_000;
/**
 * How often the saves are read while the tab is shown: an ordinary save writes no event, nor does
 * one that fails to come, so the first sentence is read again on its own. It is read at once when
 * the tab is shown again (mounted), or the window is.
 */
const READ_MS = 30_000;
/** A read older than this, with none since, means Mend isn't answering: the sentence stops claiming. */
const ANSWERED_MS = 75_000;
/** How long focus waits for the read that takes a discarded workspace's control away. */
const FOCUS_DUE_MS = 10_000;

const savesQuery = (session: string, refresh: string) =>
  queryOptions({
    queryKey: ["saves", session, refresh],
    queryFn: () => read(listSaves(session)),
    retry: false,
    placeholderData: keepPreviousData,
    // Nothing in the record says an export moved on yet: while one is on its way, and this tab is
    // shown (it is mounted only then), the saves are read again every few seconds. That is the
    // one part to take out once the server writes `export.changed`; the rest is the steady read.
    refetchInterval: (query) => (anyExporting(query.state.data) ? EXPORT_POLL_MS : READ_MS),
  });

export function SavesView({ session, projectId, mine, owner, refresh, onTell }: { readonly session: string; readonly projectId: string; readonly mine: boolean; readonly owner: string; readonly refresh: string; readonly onTell: (text: string) => void }) {
  const saves = useQuery(savesQuery(session, refresh));
  const projects = useQuery(projectsQuery());
  const repositories = projects.data?.projects.find((p) => p.id === projectId)?.repositories ?? [];
  const repository = repositories.length === 0 ? "" : repositoriesText(repositories);
  const queryClient = useQueryClient();
  const reread = () => void queryClient.invalidateQueries({ queryKey: ["saves", session] });
  // Once a discard or a choice takes away the control that opened it, focus goes where it is still
  // of use: the next item's button, else the section's heading, else the tab's first sentence.
  const first = useRef<HTMLParagraphElement>(null);
  const keptBox = useRef<HTMLElement>(null);
  const keptHeading = useRef<HTMLHeadingElement>(null);
  const leftBox = useRef<HTMLElement>(null);
  const leftHeading = useRef<HTMLHeadingElement>(null);
  const due = useRef<{ readonly section: "kept" | "left" | "recover"; readonly index: number; readonly key: string; readonly at: number } | null>(null);
  const shownKey = (saves.data?.workspaces ?? []).map((w) => `${w.node}/${w.workspace}/${w.inc}/${(w.can ?? []).join(",")}`).join(" ") + "|" + (saves.data?.stale ?? []).map((w) => `${w.node ?? ""}/${w.workspace}/${(w.can ?? []).join(",")}`).join(" ") + "|" + (saves.data?.recover ?? []).length;
  const gone = (section: "kept" | "left" | "recover", index: number) => {
    due.current = { section, index, key: shownKey, at: Date.now() };
  };
  useLayoutEffect(() => {
    const d = due.current;
    if (d === null) return;
    // Nothing changed yet: wait for the read that shows it, for a while.
    if (d.key === shownKey && Date.now() - d.at < FOCUS_DUE_MS) return;
    due.current = null;
    if (!focusLost(document.activeElement, document.body)) return;
    const box = d.section === "kept" ? keptBox.current : d.section === "left" ? leftBox.current : null;
    const openers = box === null ? [] : [...box.querySelectorAll<HTMLElement>("[data-discard-opener]")];
    const heading = d.section === "kept" ? keptHeading.current : d.section === "left" ? leftHeading.current : null;
    focusAfterGone(openers, d.index, [heading, first.current])?.focus();
  });
  // Files a recover left out: the agent isn't told on its own, so the person is offered to.
  const [leftOut, setLeftOut] = useState<{ readonly files: ReadonlyArray<string>; readonly count: number } | null>(null);
  // The page's own clock, so an age counts on between reads.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(tick);
  }, []);

  if (saves.data === undefined) {
    if (saves.isError) {
      const w = failureWords(failureOf(saves.error), "Reading the saves");
      return (
        <InlineAlert tone="info" title={w.title}>
          {w.detail}
        </InlineAlert>
      );
    }
    return <p className="text-row text-foreground-2">Reading where its saves stand…</p>;
  }
  const s = saves.data;
  // When the last read that answered was made: the age the server gave counts on from it.
  const readAt = saves.dataUpdatedAt;
  const sinceRead = Math.max(0, Math.round((Math.max(now, readAt) - readAt) / 1000));
  const answered = !saves.isError && Math.max(now, readAt) - readAt < ANSWERED_MS;
  const head = headline(s, { sinceRead, answered, leftOn: leftBehind(s), keptOn: keptBehind(s), chooser: mine ? null : owner });
  // Workspaces whose unsaved work may be discarded that aren't among the work left behind.
  const stalePlaces = new Set((s.stale ?? []).map(placeOf));
  const kept = (s.workspaces ?? []).filter((w) => (w.can ?? []).includes("discard") && !stalePlaces.has(placeOf(w)));
  const stale = s.stale ?? [];
  const chains = s.chains ?? [];
  const store = s.store;
  return (
    <div className="grid gap-5">
      {/* The question a person comes with, answered first. */}
      <p ref={first} tabIndex={-1} className={head.safe ? "text-row font-medium text-foreground outline-none" : "text-row font-medium text-warning outline-none"} aria-live="polite">
        {head.words}
      </p>
      {mine && (s.recover ?? []).length > 0 ? <RecoverChoices session={session} s={s} onDone={reread} onChosen={() => gone("recover", 0)} onLeftOut={(files, count) => setLeftOut({ files, count })} /> : null}
      {leftOut === null ? null : (
        <div className="grid gap-2 rounded-lg border px-3 py-2">
          <p className="text-row text-foreground">The agent won't know those files are gone unless you tell it.</p>
          <div>
            <Button variant="outline" size="sm" className="max-lg:h-11" onClick={() => onTell(tellAgent(leftOut.files, leftOut.count))}>
              Tell it in the next prompt
            </Button>
          </div>
        </div>
      )}
      {answered ? null : <p className="text-meta text-foreground-2">{saves.isError ? failureWords(failureOf(saves.error), "Reading the saves").title : "Mend hasn't answered for a while."} What shows below is from when it last did.</p>}
      {s.restore === "restoring" ? <p className="text-row text-foreground-2">Its work is being brought back on a new workspace.</p> : null}
      {s.restore === "failed" ? (
        <InlineAlert tone="info" title="Its work couldn't be brought back on the new workspace.">
          {sentence(s.restore_why ?? "")}
        </InlineAlert>
      ) : null}
      {(s.idle_at ?? "") === "" ? null : <p className="text-row text-foreground-2">{idleWords(s.idle_at ?? "")}</p>}
      {stale.length === 0 ? null : (
        <section ref={leftBox} aria-labelledby={`${session}-left`} className="grid gap-2">
          <h2 ref={leftHeading} tabIndex={-1} id={`${session}-left`} className="text-row font-semibold text-foreground outline-none">
            Work left on other machines
          </h2>
          <ul className="grid gap-2">
            {stale.map((w, i) => (
              <LeftItem key={placeOf(w)} onDiscarded={() => gone("left", i)} session={session} projectId={projectId} work={w} machine={machineOf(s, w)} discardable={discardableOf(s, w)} repository={repository} several={repositories.length > 1} mine={mine} onAsked={reread} />
            ))}
          </ul>
        </section>
      )}
      {!mine || kept.length === 0 ? null : (
        <section ref={keptBox} aria-labelledby={`${session}-kept`} className="grid gap-2">
          <h2 ref={keptHeading} tabIndex={-1} id={`${session}-kept`} className="text-row font-semibold text-foreground outline-none">
            Workspaces kept
          </h2>
          <ul className="grid gap-2">
            {kept.map((w, i) => (
              <li key={`${w.node}/${w.workspace}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <span className="text-row text-foreground">
                  On {(w.machine ?? "") === "" ? "another machine" : w.machine}: <span className="text-foreground-2">{sentence(w.words)}</span>
                </span>
                <DiscardControl session={session} node={w.node} workspace={w.workspace} machine={(w.machine ?? "") === "" ? "that machine" : (w.machine ?? "")} exportable={false} exportedTo={null} onExport={() => undefined} onDone={() => {
                    gone("kept", i);
                    reread();
                  }} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <details className="rounded-xl border px-4 py-3" open={!head.safe}>
        <summary className="cursor-pointer text-row font-medium text-foreground">What is saved</summary>
        <div className="mt-3 grid gap-3">
          {chains.length === 0 ? (
            <p className="text-row text-foreground-2">Nothing is saved yet.</p>
          ) : (
            <ul className="grid gap-1">
              {chains.map((c) => (
                <li key={c.chain} className="flex flex-wrap items-baseline justify-between gap-x-3 text-row">
                  <span className="text-foreground">{chainName(c.chain, repositories)}</span>
                  <span className="text-meta text-foreground-2">{c.secs >= 0 ? `saved ${secsAgo(c.secs)}, ${kindWords(c.kind)}` : `saved ${kindWords(c.kind)}`}</span>
                </li>
              ))}
            </ul>
          )}
          {store === undefined || (store.bytes ?? 0) === 0 ? null : (
            <p className="text-meta text-foreground-2">
              Its saves take {bytes(store.bytes ?? 0)} in Mend's store
              {(store.only ?? 0) > 0 ? `; deleting the session would free ${bytes(store.only ?? 0)} of it` : ""}.{(store.deleting ?? 0) > 0 ? ` ${bytes(store.deleting ?? 0)} no save needs any more is being deleted.` : ""}
            </p>
          )}
        </div>
      </details>
    </div>
  );
}

/** Work a session left on a machine when another workspace took it over, and its export as a branch. */
function LeftItem({ session, projectId, work: w, machine, discardable, repository, several, mine, onAsked, onDiscarded }: { readonly session: string; readonly projectId: string; readonly work: Stale; readonly machine: string | null; readonly discardable: boolean; readonly repository: string; readonly several: boolean; readonly mine: boolean; readonly onAsked: () => void; readonly onDiscarded: () => void }) {
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<ExportRefusal | null>(null);
  const [allowing, setAllowing] = useState(false);
  const [said, setSaid] = useState("");
  const parts = w.export_parts ?? [];
  const multi = several || parts.length > 0;
  const state = exportWords(w, machine, repository);
  const into = repository === "" ? "the project's repository" : repository;
  const canExport = mine && (w.can ?? []).includes("export") && !exporting(w);
  const named = machineWords(machine);
  const exportedTo = w.export === "exported" ? (w.branch ?? null) : null;
  const exportedNote = exportedTo === null ? null : multi ? `Each repository's work is exported to ${exportedTo}.` : `Its work is exported to ${exportedTo}.`;

  const ask = async () => {
    setPending(true);
    setRefusal(null);
    setSaid("");
    const r = await exportWork(session, { workspace: w.workspace });
    setPending(false);
    if (r.ok) {
      setSaid(`Asked: the work goes to ${r.data.branch}.`);
      onAsked();
      return;
    }
    const why = exportRefusal(r.failure);
    setRefusal(why);
    if (why.reread) onAsked();
  };
  const allow = async () => {
    setAllowing(true);
    const r = await answerGit(projectId, { answer: "allow" });
    setAllowing(false);
    if (r.ok) setRefusal({ title: "Your login is allowed for this project.", detail: "Export again.", fix: null, reread: false });
  };

  return (
    <li className="grid gap-2 rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-row font-medium text-foreground">{named.title}</span>
        <span className="text-meta text-foreground-2">{secsAgo(w.since_secs)}</span>
      </div>
      <p className="text-row text-foreground-2">
        Another workspace took this session over {secsAgo(w.since_secs)}. What this one did after its last save isn't in Mend's store: it's kept on {named.there}, as it was.
      </p>
      {state === null ? null : <p className={state.warn ? "text-meta text-warning" : "text-meta text-foreground-2"}>{state.words}</p>}
      {parts.length === 0 ? null : (
        <ul aria-label="Repositories in this export" className="mt-1 grid divide-y border-t">
          {parts.map((part) => {
            const going = exportPartGoing(part);
            const why = part.why ?? "";
            const commit = part.commit ?? "";
            return (
              <li key={part.repository} className="grid gap-0.5 py-2 first:pt-2 last:pb-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-mono text-meta font-medium text-foreground">{part.repository}</span>
                  <span className={part.state === "failed" ? "text-meta text-destructive" : part.state === "refused" ? "text-meta text-warning" : "text-meta text-foreground-2"}>
                    {exportPartState(part, machine)}
                    {going ? " …" : ""}
                  </span>
                  {commit === "" ? null : (
                    <span className="text-meta text-foreground-2">
                      Commit <span className="font-mono">{commit.slice(0, 7)}</span>
                    </span>
                  )}
                </div>
                {why !== "" && !going && part.state !== "exported" ? <p className="text-meta text-foreground-2">{sentence(why)}</p> : null}
              </li>
            );
          })}
        </ul>
      )}
      {canExport ? (
        <div className={parts.length > 0 ? "grid gap-1 border-t pt-2" : "grid gap-1"}>
          <p className="text-meta text-foreground-2">
            {multi
              ? `Export puts each repository's work on a new branch named mend/export/ and a number. Files outside every repository aren't exported. Nothing on ${named.there} is removed.`
              : `Export puts that work on a new branch of ${into}, named mend/export/ and a number. Nothing on ${named.there} is removed.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className="max-lg:h-11" disabled={pending} onClick={() => void ask()}>
              {pending ? "Asking…" : "Export as a branch"}
            </Button>
            {discardable ? <DiscardControl session={session} node={w.node ?? ""} workspace={w.workspace} machine={named.there} exportable exportedTo={exportedNote} onExport={() => void ask()} onDone={() => {
                onDiscarded();
                onAsked();
              }} /> : null}
          </div>
        </div>
      ) : mine && discardable && exporting(w) ? (
        // The work hasn't left the machine yet: discarding now would lose it, export or no export.
        <p className="text-meta text-foreground-2">An export is on its way. Discard once it's done.</p>
      ) : mine && discardable ? (
        <div>
          <DiscardControl session={session} node={w.node ?? ""} workspace={w.workspace} machine={named.there} exportable={false} exportedTo={exportedNote} onExport={() => undefined} onDone={() => {
            onDiscarded();
            onAsked();
          }} />
        </div>
      ) : null}
      <p role="status" className="text-meta text-foreground-2">
        {said}
      </p>
      {refusal === null ? null : (
        <InlineAlert tone="info" title={refusal.title} role="alert">
          {refusal.detail}
          {refusal.fix === "logins" ? (
            <span className="mt-2 block">
              <Link to="/settings/logins" className="text-foreground underline underline-offset-2">
                Connect a Git login in Settings
              </Link>
            </span>
          ) : null}
          {refusal.fix === "allow" ? (
            <span className="mt-2 block">
              <Button variant="outline" size="sm" className="max-lg:h-11" disabled={allowing} onClick={() => void allow()}>
                {allowing ? "Allowing…" : "Allow my Git login for this project"}
              </Button>
            </span>
          ) : null}
        </InlineAlert>
      )}
    </li>
  );
}

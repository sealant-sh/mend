import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { cn } from "@mend/ui/lib/utils";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";

import type { Failure } from "#/api/client.ts";
import type { ChangeList } from "#/api/generated.ts";
import { type BesideInfo, LandingPanel, type LandingRepoSummary } from "#/components/landing.tsx";
import { CopyableShown, MARKS_DRAWN_IN_LIST, Shown, ShownText } from "#/components/marked.tsx";
import { besideMoreWords, type ChangeFile, checkpointChange, columnsOf, type DiffLine, groupChangeFiles, parseDiff, ReadQueue, readChange, readDiff, retryable, stripRepoPrefix, turnChange, type Which } from "#/lib/change.ts";
import type { Conversation } from "#/lib/conversation.ts";
import { lineParts, type Part, pathParts, pathShown, textParts } from "#/lib/marks.ts";
import { savedAt } from "#/lib/publish.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * A session's change (main's `change-view.tsx` and `diff-file.tsx`): the files of its newest
 * checkpoint, or of one turn's, each folded under a header with its path and counts; a file's diff
 * is read only when it is opened. Reads go through one queue for the page, two at a time, so the
 * server's own limit is never shown as an error (lib/change.ts). A list read again, when a turn
 * ends, replaces the one shown only once it has come: open files stay open, the page keeps its
 * place, and an open file's diff is read again in place.
 */

/** How much of a big change is drawn at first, and how much more on each frame once the rest is asked for. */
const FIRST_FILES = 300;
const FIRST_LINES = 2_000;
const MORE_FILES = 500;
const MORE_LINES = 1_000;
/** Drawn in parts of this many, each its own component: a step draws only the part it adds. */
const PART = 500;

/**
 * The first `first` of `total` things to draw, and a way to draw the rest: `step` more a frame,
 * so a big list never holds the page for long.
 */
const useDrawn = (total: number, first: number, step: number): readonly [number, () => void] => {
  const [drawn, setDrawn] = useState(first);
  const [growing, setGrowing] = useState(false);
  useEffect(() => {
    if (!growing) return;
    if (drawn >= total) {
      setGrowing(false);
      return;
    }
    const frame = requestAnimationFrame(() => setDrawn((d) => d + step));
    return () => cancelAnimationFrame(frame);
  }, [growing, drawn, total, step]);
  return [Math.min(drawn, total), () => setGrowing(true)];
};

/**
 * How much of a big list is drawn, and "Show the rest" until all of it is. Once it is, the button
 * gives way to a line that takes the focus the button had, without scrolling to it.
 */
function DrawnSoFar({ drawn, total, noun, onRest }: { readonly drawn: number; readonly total: number; readonly noun: string; readonly onRest: () => void }) {
  const [asked, setAsked] = useState(false);
  const done = useRef<HTMLParagraphElement>(null);
  const all = drawn >= total;
  useEffect(() => {
    if (all && asked && (document.activeElement === null || document.activeElement === document.body)) done.current?.focus({ preventScroll: true });
  }, [all, asked]);
  if (all)
    return asked ? (
      <p ref={done} tabIndex={-1} className="text-center text-meta text-foreground-2 outline-none">
        All {total.toLocaleString("en")} {noun} shown.
      </p>
    ) : null;
  return (
    <div className="grid justify-items-center gap-1">
      <p className="text-meta text-foreground-2">
        {drawn.toLocaleString("en")} of {total.toLocaleString("en")} {noun} shown.
      </p>
      <Button
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        onClick={() => {
          setAsked(true);
          onRest();
        }}
      >
        Show the rest
      </Button>
    </div>
  );
}

/** A failure's words, and whether the person may try again. */
type Failed = Words & { readonly retry: boolean };

const failed = (f: Failure): Failed => ({ ...changeWords(f), retry: retryable(f) });

function FailedAlert({ failure, onRetry }: { readonly failure: Failed; readonly onRetry: () => void }) {
  return (
    <InlineAlert tone="info" title={failure.title}>
      {failure.detail}
      {failure.retry ? (
        <span className="mt-2 block">
          <Button variant="outline" size="sm" className="max-lg:h-11" onClick={onRetry}>
            Try again
          </Button>
        </span>
      ) : null}
    </InlineAlert>
  );
}

const STATUS: Readonly<Record<string, { readonly mark: string; readonly words: string }>> = {
  added: { mark: "A", words: "added" },
  modified: { mark: "M", words: "changed" },
  deleted: { mark: "D", words: "deleted" },
  renamed: { mark: "R", words: "renamed" },
  copied: { mark: "C", words: "copied" },
  type_changed: { mark: "T", words: "changed type" },
};

/** What a refusal of the change says, in words: the server's own, which are written for a person. */
export const changeWords = (f: Failure): Words => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "no_checkpoint":
        return { title: "No change yet.", detail: f.message === "" ? "The end of the first turn makes the session's first checkpoint." : sentence(f.message) };
      case "running":
        return { title: "That turn hasn't ended.", detail: sentence(f.message) };
      // The queue waits for these on its own: one that comes back here has spent its tries.
      case "making":
        return { title: "The checkpoint is still being made.", detail: "This page waited for it for a while and stopped. Try again in a moment." };
      case "busy":
        return { title: "The server is still busy.", detail: "This page waited for it for a while and stopped. Try again in a moment." };
      case "no_base":
      case "refused":
        return { title: "Mend can't show this change.", detail: sentence(f.message) };
      case "too_large":
        return { title: "Too large to show here.", detail: "mend diff shows it in a terminal." };
      case "path_not_text":
        return { title: "This file's name isn't text.", detail: "Its diff is in the whole change: mend diff shows it." };
      case "no_file":
        return { title: "This file isn't in the change any more.", detail: "The change moved on; open it again from the list." };
      case "no_repository":
        return { title: "That repository isn't in this session.", detail: sentence(f.message) };
      case "no_store":
        return { title: "This server keeps no saves.", detail: "So it has no checkpoints, diffs or landings to show. Whoever runs it can start it with a store to keep them." };
    }
  }
  return failureWords(f, "Reading the change");
};

const dirAndName = (path: string): { readonly dir: string; readonly name: string } => {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", name: path } : { dir: path.slice(0, at + 1), name: path.slice(at + 1) };
};

export function ChangeView({ session, conversation, projectId, mine, landing, asked = null, ownerName = "", onConversation }: { readonly session: string; readonly conversation: Conversation; readonly projectId: string; readonly mine: boolean; readonly landing: string; readonly asked?: { readonly checkpoint: number; readonly savedAt: string } | null; readonly ownerName?: string; readonly onConversation?: ((landing: string) => void) | undefined }) {
  const queue = useMemo(() => new ReadQueue(2), []);
  // Which change: the whole session's, at first, or the one an ask to publish showed.
  const [turn, setTurn] = useState<Which>(asked === null ? "" : checkpointChange(asked.checkpoint));
  const [repoFilter, setRepoFilter] = useState("");
  // Remember all repository names, counts, and beside files from unfiltered reads so the filter
  // select and the Land box keep the whole session in view while a single repository is filtered.
  const [allRepos, setAllRepos] = useState<ReadonlyArray<LandingRepoSummary>>([]);
  const [allBeside, setAllBeside] = useState<BesideInfo | null>(null);
  // The last list read, and the last failure, each for the (turn, repo) it was read for: a list
  // read again replaces the one shown only when it comes, and a failure then shows above what is kept.
  const readKey = `${turn}|${repoFilter}`;
  const [list, setList] = useState<{ readonly key: string; readonly list: ChangeList } | null>(null);
  const [failure, setFailure] = useState<{ readonly key: string; readonly failure: Failed } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const turns = [...conversation.turns.values()].filter((t) => t.phase === "settled").sort((a, b) => a.ordinal - b.ordinal);
  // A turn that ends makes a checkpoint: the list is read again when the number of ended turns moves.
  const ended = turns.length;

  useEffect(() => {
    let live = true;
    void queue
      .run(
        () => readChange(session, turn, repoFilter),
        () => live && setWaiting(true),
      )
      .then((r) => {
        if (!live) return;
        setWaiting(false);
        if (r.ok) {
          setList({ key: readKey, list: r.data });
          setFailure(null);
          if (repoFilter === "") {
            const grouped = groupChangeFiles(r.data);
            setAllRepos(grouped === null ? [] : grouped.map((g) => ({ repository: g.repository, state: g.state, files: g.files.length })));
            const b = r.data.beside ?? [];
            setAllBeside(b.length === 0 ? null : { files: b, more: r.data.beside_more, cut: r.data.beside_cut });
          }
        } else setFailure({ key: readKey, failure: failed(r.failure) });
      });
    return () => {
      live = false;
    };
  }, [queue, session, turn, repoFilter, readKey, ended, attempt]);

  const shown = list !== null && list.key === readKey ? list.list : null;
  const failing = failure !== null && failure.key === readKey ? failure.failure : null;
  const files = shown === null ? [] : shown.files;
  const groups = useMemo(() => (shown === null ? null : groupChangeFiles(shown)), [shown]);
  const [drawn, drawRest] = useDrawn(files.length, FIRST_FILES, MORE_FILES);
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const beside = shown?.beside ?? [];
  const besideMore = besideMoreWords(shown?.beside_more, shown?.beside_cut);

  // Allocate the `drawn` row budget across repository groups in order.
  const drawnGroups = useMemo(() => {
    if (groups === null) return null;
    let remaining = drawn;
    return groups.map((g) => {
      const take = Math.min(g.files.length, remaining);
      remaining -= take;
      return { ...g, take };
    });
  }, [groups, drawn]);

  const summary =
    shown === null
      ? failing !== null
        ? ""
        : waiting
          ? "The server is busy; reading the change when it can…"
          : "Reading the change…"
      : `${files.length === 1 ? "1 file" : `${files.length} files`}${groups === null ? "" : repoFilter === "" ? ` across ${groups.length} ${groups.length === 1 ? "repository" : "repositories"}` : ` in ${repoFilter}`}, +${added} −${removed}${shown.cut === true ? " (the first 10,000)" : ""}`;

  return (
    <div className="grid gap-4">
      {/* Read again on a landing's or a pull request's event, or when the session's landing moves on. */}
      <LandingPanel session={session} projectId={projectId} mine={mine} refresh={`${conversation.landingSeq}:${landing}`} ownerName={ownerName} repositories={allRepos} beside={allBeside} onConversation={onConversation} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-row text-foreground-2" aria-live="polite">
          {summary}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {allRepos.length > 1 ? (
            <label className="flex items-center gap-2 text-row text-foreground-2">
              Repository
              <NativeSelect value={repoFilter} onChange={(e) => setRepoFilter(e.target.value)} aria-label="Which repository">
                <NativeSelectOption value="">All repositories</NativeSelectOption>
                {allRepos.map((r) => (
                  <NativeSelectOption key={r.repository} value={r.repository}>
                    {r.repository}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          ) : null}
          {/* Always there, so the first turn to end moves nothing on the page. */}
          <label className="flex items-center gap-2 text-row text-foreground-2">
            Show
            <NativeSelect value={turn} onChange={(e) => setTurn(e.target.value as Which)} aria-label="Which change">
              <NativeSelectOption value="">The whole session</NativeSelectOption>
              {turns.map((t) => (
                <NativeSelectOption key={t.id} value={turnChange(t.ordinal)}>
                  Turn {t.ordinal}
                </NativeSelectOption>
              ))}
              {asked === null ? null : <NativeSelectOption value={checkpointChange(asked.checkpoint)}>{savedAt(asked.savedAt) === "" ? "As asked to publish" : `As asked to publish, saved at ${savedAt(asked.savedAt)}`}</NativeSelectOption>}
            </NativeSelect>
          </label>
        </div>
      </div>
      {shown !== null && shown.behind !== undefined && shown.behind !== "" ? <p className="text-meta text-foreground-2">{sentence(shown.behind)}</p> : null}
      {failing === null ? null : <FailedAlert failure={failing} onRetry={() => setAttempt((a) => a + 1)} />}
      {shown === null ? null : drawnGroups !== null ? (
        <>
          <div className="grid gap-5">
            {drawnGroups.map((g) => {
              const headingId = `${session}-repo-${g.repository}`;
              return (
                <section key={g.repository} aria-labelledby={headingId} className="grid min-w-0 gap-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 id={headingId} className="font-mono text-row font-semibold text-foreground">
                      {g.repository}
                    </h3>
                    {g.state === "made" ? (
                      g.files.length === 0 ? (
                        <span className="text-meta text-foreground-2">No files changed</span>
                      ) : (
                        <span className="font-mono text-meta text-foreground-2">
                          {g.files.length === 1 ? "1 file" : `${g.files.length} files`}, <span className="text-success">+{g.added}</span> <span className="text-destructive">−{g.removed}</span>
                        </span>
                      )
                    ) : g.state === "making" ? (
                      <span className="text-meta text-foreground-2">Checkpoint being made…</span>
                    ) : g.state === "gone" ? (
                      <span className="text-meta text-foreground-2">Removed from workspace</span>
                    ) : g.state === "refused" ? (
                      <span className="text-meta text-destructive">Checkpoint refused</span>
                    ) : (
                      <span className="text-meta text-foreground-2">{sentence(g.state)}</span>
                    )}
                  </div>
                  {g.state === "gone" && g.why !== "" ? <p className="text-meta text-foreground-2">{sentence(g.why)}</p> : null}
                  {g.state === "refused" ? (
                    <InlineAlert tone="info" title={`Mend can't show ${g.repository}'s change.`}>
                      {g.why === "" ? "Its checkpoint could not be made." : sentence(g.why)}
                    </InlineAlert>
                  ) : null}
                  {g.state === "made" && g.files.length > 0 ? (
                    g.take === 0 ? (
                      <p className="text-meta text-foreground-2">Files shown once you open the rest below.</p>
                    ) : (
                      <div className="min-w-0 overflow-clip rounded-xl border [&>div:first-child>section:first-child]:border-t-0">
                        {Array.from({ length: Math.ceil(g.take / PART) }, (_, n) => (
                          <FilePart
                            key={n}
                            files={g.files}
                            from={n * PART}
                            to={Math.min((n + 1) * PART, g.take)}
                            session={session}
                            turn={turn}
                            repository={repoFilter}
                            displayPrefix={repoFilter === "" ? g.repository : ""}
                            checkpoint={shown.checkpoint}
                            queue={queue}
                          />
                        ))}
                      </div>
                    )
                  ) : null}
                </section>
              );
            })}
          </div>
          <DrawnSoFar drawn={drawn} total={files.length} noun="files" onRest={drawRest} />
          {beside.length > 0 ? (
            <section aria-labelledby={`${session}-beside`} className="grid gap-1 border-t pt-3">
              <h3 id={`${session}-beside`} className="text-row font-semibold text-foreground">
                Not in any repository
              </h3>
              <p className="text-meta text-foreground-2">These files are saved, but they aren't in any repository, so no diff shows them and no landing takes them:</p>
              <p className="font-mono text-meta break-words text-foreground">
                {beside.map((b, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- fixed list from one server response
                  <span key={i}>
                    {i === 0 ? null : ", "}
                    <ShownText text={b} ltr limit={MARKS_DRAWN_IN_LIST} />
                  </span>
                ))}
                {besideMore === "" ? null : <span className="font-sans text-foreground-2">{besideMore}</span>}
              </p>
            </section>
          ) : null}
        </>
      ) : files.length === 0 ? (
        <p className="text-row text-foreground-2">No files changed.</p>
      ) : (
        <>
          {/* Block flow, not a grid: a part added lays out only itself. Clipped to its corners with
              `overflow: clip`, which, unlike `hidden`, is no scroll container, so a file's header
              sticks to the panel's top; and, being none, it takes `min-w-0` to stay a grid item as
              wide as the view. A part paints nothing outside itself, so the rings inside are drawn
              inset. */}
          <div className="min-w-0 overflow-clip rounded-xl border [&>div:first-child>section:first-child]:border-t-0">
            {Array.from({ length: Math.ceil(drawn / PART) }, (_, n) => (
              <FilePart key={n} files={files} from={n * PART} to={Math.min((n + 1) * PART, drawn)} session={session} turn={turn} repository="" displayPrefix="" checkpoint={shown.checkpoint} queue={queue} />
            ))}
          </div>
          <DrawnSoFar drawn={drawn} total={files.length} noun="files" onRest={drawRest} />
        </>
      )}
    </div>
  );
}

/** Files `from` to `to` of a list: drawn again only when the list, or what of it is drawn, changes. */
const FilePart = memo(function FilePart({ files, from, to, session, turn, repository, displayPrefix, checkpoint, queue }: { readonly files: ReadonlyArray<ChangeFile>; readonly from: number; readonly to: number; readonly session: string; readonly turn: Which; readonly repository: string; readonly displayPrefix: string; readonly checkpoint: number; readonly queue: ReadQueue }) {
  // A part off the screen is neither laid out nor painted until it comes near (`content-visibility`),
  // sized meanwhile by its rows, about 41 px each, then by its last real size.
  return (
    <div className="[content-visibility:auto]" style={{ containIntrinsicBlockSize: `auto ${(to - from) * 41}px` }}>
      {files.slice(from, to).map((f) => (
        // By path, not checkpoint: a list read again keeps each file's state, open or not.
        <FileDiff key={`${turn === "" ? "all" : turn}:${repository}:${f.path}`} session={session} turn={turn} repository={repository} displayPrefix={displayPrefix} checkpoint={checkpoint} file={f} queue={queue} />
      ))}
    </div>
  );
});

function FileDiff({ session, turn, repository, displayPrefix, checkpoint, file, queue }: { readonly session: string; readonly turn: Which; readonly repository: string; readonly displayPrefix: string; readonly checkpoint: number; readonly file: ChangeFile; readonly queue: ReadQueue }) {
  const [open, setOpen] = useState(false);
  // The diff last read, of the checkpoint it was read at: one of an earlier checkpoint stays shown
  // while the file is read again. A failure is of one try (`attempt`) at one checkpoint.
  const [diff, setDiff] = useState<{ readonly text: string; readonly checkpoint: number } | null>(null);
  const [failure, setFailure] = useState<{ readonly failure: Failed; readonly key: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const key = `${checkpoint}:${attempt}`;
  const current = diff !== null && diff.checkpoint === checkpoint;
  const failing = failure !== null && failure.key === key ? failure.failure : null;
  const bodyId = useId();
  const status = STATUS[file.status] ?? { mark: "?", words: file.status };
  const shownFilePath = stripRepoPrefix(file.path, displayPrefix);
  const shownOldPath = file.old_path === undefined || file.old_path === "" ? undefined : stripRepoPrefix(file.old_path, displayPrefix);
  const { dir, name } = dirAndName(shownFilePath);
  // Its name as a person is shown it: each hidden character marked, from its bytes when they aren't UTF-8.
  const fromBytes = file.path_hex !== undefined && file.path_hex !== "";
  const shownPath = fromBytes ? pathShown(file.path, file.path_hex) : pathShown(shownFilePath, undefined);

  // Read when open and not read at this checkpoint, nor failed at this try.
  const wanted = open && !current && failing === null;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void queue
      .run(
        () => readDiff(session, file.path, turn, repository),
        () => live && setWaiting(true),
      )
      .then((r) => {
        if (!live) return;
        setWaiting(false);
        if (r.ok) {
          setDiff({ text: r.data, checkpoint });
          setFailure(null);
        } else setFailure({ failure: failed(r.failure), key });
      });
    return () => {
      live = false;
    };
  }, [wanted, key, checkpoint, queue, session, file.path, turn, repository]);

  const toggle = () => {
    // A file opened again after a failure is read again.
    if (!open && failure !== null) setAttempt((a) => a + 1);
    setOpen(!open);
  };

  return (
    <section aria-label={shownPath} className="min-w-0 border-t bg-background">
      <div className="sticky top-0 z-10 flex min-h-10 items-center gap-2.5 bg-background pr-3 pl-3">
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={toggle} className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-md text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset max-lg:min-h-11">
          {open ? <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-foreground-2" /> : <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-foreground-2" />}
          <span aria-hidden className="w-4 shrink-0 font-mono text-meta text-foreground-2">
            {status.mark}
          </span>
          <span className="min-w-0 truncate font-mono text-meta">
            {shownOldPath === undefined ? null : (
              <span className="text-foreground-2">
                <Shown parts={file.old_path_hex !== undefined && file.old_path_hex !== "" ? pathParts(file.old_path ?? "", file.old_path_hex) : textParts(shownOldPath)} ltr limit={MARKS_DRAWN_IN_LIST} /> →{" "}
              </span>
            )}
            {fromBytes ? (
              <span className="text-foreground">
                <Shown parts={pathParts(file.path, file.path_hex)} ltr limit={MARKS_DRAWN_IN_LIST} />
              </span>
            ) : (
              <>
                <span className="text-foreground-2">
                  <Shown parts={textParts(dir)} ltr limit={MARKS_DRAWN_IN_LIST} />
                </span>
                <span className="text-foreground">
                  <Shown parts={textParts(name)} ltr limit={MARKS_DRAWN_IN_LIST} />
                </span>
              </>
            )}
          </span>
          <span className="sr-only">, {status.words}</span>
        </button>
        <span className="shrink-0 font-mono text-meta">
          {file.binary ? (
            <span className="text-foreground-2">binary</span>
          ) : (
            <>
              <span className="text-success">+{file.added}</span> <span className="text-destructive">−{file.removed}</span>
            </>
          )}
        </span>
      </div>
      {open ? (
        <div id={bodyId} className="border-t">
          {failing !== null ? (
            <div className="p-3">
              <FailedAlert failure={failing} onRetry={() => setAttempt((a) => a + 1)} />
            </div>
          ) : current ? null : (
            <p className="px-4 py-3 text-meta text-foreground-2" aria-live="polite">
              {waiting ? "The server is busy; reading the diff when it can…" : diff === null ? "Reading the diff…" : "The change moved on: reading this file's diff again…"}
            </p>
          )}
          {diff === null ? null : <DiffLines text={diff.text} path={shownPath} />}
        </div>
      ) : null}
    </section>
  );
}

/** A line with nothing to mark: printable ASCII, tabs, and a carriage return at its end. */
const plainLine = (text: string): boolean => /^[\x20-\x7e\t]*\r?$/.test(text);

function DiffLines({ text, path }: { readonly text: string; readonly path: string }) {
  const lines = useMemo(() => parseDiff(text), [text]);
  // Each line's marks (lib/marks.ts), for every diff: a right-to-left override or a character of no
  // width in code hides what it does. None for a plain line, which is most.
  const marked = useMemo(() => lines.map((l) => (plainLine(l.text) ? null : lineParts(l.text))), [lines]);
  // As wide as its longest line as drawn, marks and all, in the font's columns, beside the number
  // columns (8, 8 and 3) and the text's right padding: every part the same, so a long line's color
  // runs under all its text.
  const width = useMemo(() => `calc(${19 + lines.reduce((most, l, i) => Math.max(most, columnsOf(shownLine(l.text, marked[i] ?? null))), 0)}ch + 1rem)`, [lines, marked]);
  const [drawn, drawRest] = useDrawn(lines.length, FIRST_LINES, MORE_LINES);
  if (lines.length === 0) return <p className="px-4 py-3 text-meta text-foreground-2">No lines changed.</p>;
  return (
    <>
      {/* Long lines scroll sideways: the box takes focus, so a keyboard scrolls it too (WCAG 2.1.1;
          axe's scrollable-region-focusable). */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <div className="overflow-x-auto outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset" tabIndex={0} role="group" aria-label={`Diff of ${path}`}>
        {Array.from({ length: Math.ceil(drawn / PART) }, (_, n) => (
          <LinePart key={n} lines={lines} marked={marked} from={n * PART} to={Math.min((n + 1) * PART, drawn)} width={width} />
        ))}
      </div>
      {lines.length > FIRST_LINES ? (
        <div className="border-t px-4 py-3">
          <DrawnSoFar drawn={drawn} total={lines.length} noun="lines" onRest={drawRest} />
        </div>
      ) : null}
    </>
  );
}

/** Lines `from` to `to` of a diff, as their own rows: drawn again only when what of it is drawn changes. */
/** A line as it is drawn: its text, or its parts with their marks. */
const shownLine = (text: string, parts: ReadonlyArray<Part> | null): string => (parts === null ? text : parts.map((p) => p.text).join(""));

const LinePart = memo(function LinePart({ lines, marked, from, to, width }: { readonly lines: ReadonlyArray<DiffLine>; readonly marked: ReadonlyArray<ReadonlyArray<Part> | null>; readonly from: number; readonly to: number; readonly width: string }) {
  // A table of its own, laid out by its columns' set widths: a part added lays out only itself, and
  // the parts' columns line up.
  return (
    // Off the screen, neither laid out nor painted until it comes near; about 16 px a line till then.
    // It paints nothing outside itself (`content-visibility` contains its paint), so it is as wide as
    // its table, in the table's own font, for the box around to scroll.
    <div className="min-w-full font-mono text-xs [content-visibility:auto]" style={{ containIntrinsicBlockSize: `auto ${(to - from) * 16}px`, width }}>
    <table className="w-full table-fixed border-collapse font-mono text-xs">
      <colgroup>
        <col className="w-[8ch]" />
        <col className="w-[8ch]" />
        <col className="w-[3ch]" />
        <col />
      </colgroup>
      <tbody>
      {lines.slice(from, to).map((l, i) => (
        <tr
          // A line's place is its name: the diff doesn't change while it is shown.
          // oxlint-disable-next-line no-array-index-key
          key={from + i}
          className={cn(l.kind === "added" && "bg-success/10", l.kind === "removed" && "bg-destructive/10", l.kind === "hunk" && "bg-muted text-foreground-2")}
        >
          <td className="px-2 text-right whitespace-nowrap text-foreground-2 select-none">{l.old ?? ""}</td>
          <td className="px-2 text-right whitespace-nowrap text-foreground-2 select-none">{l.new ?? ""}</td>
          <td className="pl-1 text-foreground-2 select-none" aria-hidden>
            {l.kind === "added" ? "+" : l.kind === "removed" ? "−" : ""}
          </td>
          <td className={cn("pr-4 whitespace-pre text-foreground", l.kind === "note" && "text-foreground-2 italic")}>
            {/* Said to a screen reader, and left out of a copy of the line. */}
            {l.kind === "added" ? <span className="sr-only select-none">Added: </span> : l.kind === "removed" ? <span className="sr-only select-none">Removed: </span> : null}
            {(() => {
              const parts = marked[from + i] ?? null;
              return parts === null ? l.text : <CopyableShown parts={parts} />;
            })()}
          </td>
        </tr>
      ))}
      </tbody>
    </table>
    </div>
  );
});

import type { FeatureUpdateAnswer, FeatureUpdateRequest } from "@mend/api-contracts";
import { INFERENCE_LOGIN_NAMES } from "@mend/domain";
import {
  checkContextIssue,
  type FeatureMapSnapshot,
  featureUpdateLogin,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpIcon, ChevronDownIcon, ChevronUpIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import type { ProjectDetailDto } from "#/lib/api";
import { agentLogin } from "#/lib/new-session";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { agoWords } from "#/lib/review-comments";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";
import { useMinute } from "#/lib/use-inbox";

import type { Destination } from "./editor.tsx";
import { useCheckEvidence } from "./evidence.tsx";
import { contextualFeaturePrompts, date, isOpen, type Progress } from "./model.ts";
import {
  featureRecords,
  lastReply,
  latestCheckSubject,
  recordText,
  type Source,
} from "./update-records.ts";

interface Message {
  at: number;
  agent: string;
  text: string;
  citations: Source[];
}
interface Thread {
  update?: Message & { stamp: string };
  earlier?: number;
  turns: (Message & { question: string })[];
  draft: string;
  collapsed: boolean;
  pending: { question: string | null } | null;
  failure: { question: string | null; reason: string } | null;
}
const initial: Thread = { turns: [], draft: "", collapsed: false, pending: null, failure: null };

// Keep private drafts and replies in the map's memory across navigation, including in-flight
// answers. They must never be written to shared feature settings or another viewer's thread.
export function useFeatureThreads() {
  const [threads, set] = useState(new Map<string, Thread>());
  return {
    read: (id: string) => threads.get(id) ?? initial,
    change: (id: string, patch: Partial<Thread>) =>
      set((prev) => new Map(prev).set(id, { ...(prev.get(id) ?? initial), ...patch })),
  };
}

type Props = {
  viewer: string;
  detail: ProjectDetailDto;
  snapshot: FeatureMapSnapshot;
  feature: MapFeature;
  linked: readonly Progress[];
  sessions: readonly ProjectSessionRow[];
  rows: readonly ProjectSessionRow[];
  threads: ReturnType<typeof useFeatureThreads>;
  go: (to: Destination) => void;
  bare?: boolean;
};

function useRecords({ snapshot, detail, feature, linked, sessions, rows }: Props) {
  const subject = latestCheckSubject(feature, linked);
  const check = subject?.checks?.at(-1);
  const row = sessions.find((r) => r.id === check?.session);
  const change = subject && "goal" in subject ? subject : undefined;
  const target = change
    ? sessions.find((r) => r.worktreeId === change.worktree)?.worktree
    : feature.release.trim() || detail.project.defaultBranch;
  const { pending, latest, checkpoint, staleReason } = useCheckEvidence(
    row,
    subject,
    target,
    check ? checkContextIssue(check, snapshot.context, snapshot.map.bugs) : null,
    row,
  );
  const records = featureRecords(
    snapshot.map,
    feature,
    linked,
    rows,
    detail.worktreeAnnotations,
    check
      ? {
          label: "Last live check",
          target: change ? { kind: "change", id: change.id } : { kind: "check" },
          text: JSON.stringify({
            change: change?.title,
            at: check.at,
            target: check.target,
            status: row?.status.word ?? "Unavailable",
            capture: latest?.artifact.capture._tag ?? "No capture",
            observed: latest?.artifact.observedFrom,
            latestCheckpoint: checkpoint?.id,
            staleReason,
            verdict: check.review?.verdict ?? "Unreviewed",
            note: check.review?.note,
          }),
        }
      : undefined,
  );
  return { records, pending, staleCheck: !!staleReason };
}

function MessageBody({
  message,
  go,
  feature,
}: {
  message: Message;
  go: Props["go"];
  feature: string;
}) {
  const citations = message.citations.filter((c) => c.target.kind !== "feature");
  return (
    <div aria-live="polite" className="grid min-w-0 gap-1.5">
      <p className="whitespace-pre-wrap wrap-anywhere text-prose">{message.text}</p>
      {citations.length > 0 && (
        <div className="flex flex-wrap gap-x-4 text-meta text-info">
          {citations.map(({ target, label }) => {
            const citationKey = JSON.stringify([target, label]);
            const style =
              "inline-flex min-h-11 max-w-full items-center text-left wrap-anywhere hover:underline md:min-h-6";
            if (target.kind === "pr")
              return (
                <a
                  className={style}
                  key={citationKey}
                  href={target.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {label}
                </a>
              );
            if (target.kind === "session")
              return (
                <Link
                  key={citationKey}
                  className={style}
                  {...sessionLink(target.id)}
                  target="_blank"
                >
                  {label}
                </Link>
              );
            return (
              <button
                type="button"
                className={style}
                key={citationKey}
                onClick={() => {
                  if (target.kind === "change") go({ feature, change: target.id });
                  else if (target.kind === "bug") go({ bug: target.id });
                  else
                    document
                      .getElementById(
                        target.kind === "check" ? "feature-live-check" : "feature-heading",
                      )
                      ?.focus();
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function FeatureUpdate(props: Props) {
  const { feature, viewer, detail, snapshot, linked, go, threads, bare } = props;
  const id = detail.project.id;
  const key = JSON.stringify([viewer, id, feature.id]);
  const thread = threads.read(key);
  const change = (patch: Partial<Thread>) => threads.change(key, patch);
  const { records, pending, staleCheck } = useRecords(props);
  const openBugs = snapshot.map.bugs.filter((b) => b.features.includes(feature.id) && isOpen(b));
  const prompts = contextualFeaturePrompts(snapshot.map, feature, linked, openBugs, staleCheck);
  const stamp = JSON.stringify(records);
  const { update, turns, collapsed, failure, draft } = thread;
  const now = useMinute();
  const trpc = useTRPC();
  const client = useQueryClient();
  const mutation = useMutation(trpc.projects.featureUpdate.mutationOptions({ retry: false }));
  const busy = !!thread.pending || mutation.isPending;
  const stale = update && update.stamp !== stamp;

  async function ask(question: string | null) {
    if (busy || pending) return;
    change({
      pending: { question },
      failure: null,
      ...(question ? { collapsed: false, draft: "" } : {}),
    });
    try {
      const identity = await client.fetchQuery(
        trpc.platform.sealantIdentity.queryOptions(undefined, { retry: false }),
      );
      const provider = featureUpdateLogin(
        (login) => agentLogin(identity.accounts, login) === "ready",
        identity.inferenceAntigravity,
      );
      if (!provider) {
        change({
          failure: {
            question,
            reason: identity.inferenceAntigravity
              ? "Connect Codex, Claude or Antigravity to ask about this feature."
              : "Connect Codex or Claude to ask about this feature.",
          },
        });
        return;
      }
      // Only fetch a short window of the most recent linked sessions when explicitly asked.
      const recent = records.filter((r) => r.target.kind === "session").slice(0, 3);
      const facts = await Promise.all(
        records.map(async (record) => {
          const text = recordText(record);
          if (record.target.kind !== "session" || !recent.includes(record)) return text;
          const page = await client
            .fetchQuery(
              trpc.sessions.historyItems.queryOptions(
                { id: record.target.id, cursor: null, limit: 16 },
                { staleTime: 0, retry: false },
              ),
            )
            .catch(() => null);
          const reply = page && lastReply(page.items);
          return (
            text + (reply ? " · Agent said: " + reply : " · No recent reply available.")
          ).slice(0, 900);
        }),
      );
      const request: FeatureUpdateRequest = {
        feature: feature.id,
        revision: snapshot.revision,
        provider,
        question,
        records: facts,
        previousUpdate: question ? (update?.text ?? null) : null,
        history: question
          ? turns.slice(-6).map((t) => ({ question: t.question, answer: t.text }))
          : [],
      };
      const { answer, failure: reason } = await mutation.mutateAsync({ id, request });
      if (!answer) {
        if (reason === "changed")
          void client.invalidateQueries({ queryKey: trpc.projects.featureMap.queryKey({ id }) });
        change({
          failure: {
            question,
            reason:
              reason === "changed"
                ? "The feature map changed. Try again with the latest records."
                : "The agent didn’t return a usable update. Try again.",
          },
        });
        return;
      }
      const at = Date.now();
      const agent = INFERENCE_LOGIN_NAMES[provider];
      function message(part: FeatureUpdateAnswer["update"]): Message {
        return {
          at,
          agent,
          text: part.text,
          citations: [...new Set(part.sources)].flatMap((n) => {
            const item = records[n - 1];
            return item ? [{ label: item.label, target: item.target }] : [];
          }),
        };
      }
      change({
        update: { ...message(answer.update), stamp },
        ...(stale ? { earlier: turns.length } : {}),
        turns:
          question && answer.reply ? [...turns, { ...message(answer.reply), question }] : turns,
      });
    } catch {
      change({
        failure: {
          question,
          reason: "Couldn’t reach the agent. Check your connection and try again.",
        },
      });
    } finally {
      change({ pending: null });
    }
  }

  return (
    <section
      className={bare ? "grid min-w-0 content-start gap-3" : "grid min-w-0 gap-3 border-t pt-3"}
      aria-label="Feature update"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <h3 className="flex items-center gap-2 font-semibold">
            <svg
              aria-hidden="true"
              className="size-6"
              viewBox="0 0 42 42"
              strokeWidth="3.2"
              strokeLinecap="round"
              fill="none"
            >
              <path d="M17 4 L24 14 L18.5 24 L26 38" stroke="currentColor" strokeLinejoin="round" />
              <path
                d="M13.5 11.5 L29 6.5 M13 21.5 L28.5 16.5 M14.5 33 L30 28"
                className="stroke-primary"
              />
            </svg>
            Feature update
          </h3>
          {update && (
            <time title={date(update.at)} className="text-meta text-muted-foreground">
              {update.agent} · {agoWords(new Date(update.at), now)}
            </time>
          )}
        </div>
        <Button
          variant="ghost"
          className="max-md:min-h-11"
          disabled={busy || pending}
          onClick={() => void ask(null)}
        >
          <RefreshCwIcon />
          {thread.pending?.question === null ? "Updating…" : update ? "Refresh" : "Get update"}
        </Button>
      </div>
      {stale && (
        <p role="status" className="font-medium">
          Outdated · Linked records changed since this update.
        </p>
      )}
      {update ? (
        <MessageBody message={update} go={go} feature={feature.id} />
      ) : (
        !busy &&
        !failure && (
          <p className="text-muted-foreground">
            Get a summary of what changed and what needs your attention.
          </p>
        )
      )}
      {!collapsed &&
        turns.map((turn, index) => (
          <div key={turn.at} className="grid min-w-0 gap-2 border-t pt-3">
            {index === 0 && !!thread.earlier && (
              <p className="text-meta text-muted-foreground">Earlier messages</p>
            )}
            {index === thread.earlier && index > 0 && (
              <p className="text-meta text-muted-foreground">After the linked records changed</p>
            )}
            <p className="max-w-prose justify-self-end rounded-lg bg-muted px-3 py-2 whitespace-pre-wrap wrap-anywhere">
              {turn.question}
            </p>
            <time className="text-meta text-muted-foreground" title={date(turn.at)}>
              {turn.agent} · {agoWords(new Date(turn.at), now)}
            </time>
            <MessageBody message={turn} go={go} feature={feature.id} />
          </div>
        ))}
      {thread.pending?.question && (
        <p className="justify-self-end rounded-lg bg-muted px-3 py-2 wrap-anywhere">
          {thread.pending.question}
        </p>
      )}
      <div role="status" className="text-meta text-muted-foreground empty:hidden">
        {busy
          ? thread.pending?.question
            ? "Reading linked activity…"
            : null
          : pending
            ? "Loading the last check…"
            : null}
      </div>
      {failure && (
        <div role="alert" className="grid min-w-0 gap-1">
          {failure.question && <p className="wrap-anywhere">{failure.question}</p>}
          <p className="text-destructive">
            {failure.reason} {update && "The previous update is still here."}
          </p>
          <div className="flex items-center gap-4">
            <Button
              className="max-md:min-h-11"
              variant="outline"
              disabled={busy || pending}
              onClick={() => void ask(failure.question)}
            >
              Try again
            </Button>
            <Link className="text-info" to="/settings/agent-logins">
              Agent logins
            </Link>
          </div>
        </div>
      )}
      <form
        className="group grid min-w-0 grid-cols-1 gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) void ask(draft.trim());
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 text-meta text-muted-foreground">
          <span>Read-only</span>
          {!!turns.length && (
            <Button
              variant="ghost"
              type="button"
              className="max-md:min-h-11"
              aria-expanded={!collapsed}
              onClick={() => change({ collapsed: !collapsed })}
            >
              {collapsed ? <ChevronDownIcon /> : <ChevronUpIcon />}
              {collapsed ? "Show conversation (" + turns.length + ")" : "Hide conversation"}
            </Button>
          )}
        </div>
        <div className="flex items-end gap-2 rounded-xl border border-input bg-card p-1.5 shadow-card focus-within:ring-2 focus-within:ring-ring">
          <textarea
            rows={1}
            maxLength={2000}
            className="field-sizing-content max-h-32 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 outline-none md:min-h-8"
            aria-label={"Ask about " + feature.name}
            placeholder={turns.length ? "Ask a follow-up…" : "Ask about this feature…"}
            value={draft}
            onChange={(e) => change({ draft: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button
            type="submit"
            size="icon"
            className="max-md:size-11"
            aria-label="Send question"
            disabled={!draft.trim() || busy || pending}
          >
            <ArrowUpIcon />
          </Button>
        </div>
        {!draft && !busy && !turns.length && (
          <div className="grid gap-1 pt-1">
            <span className="text-meta text-muted-foreground">Try asking</span>
            <div className="grid justify-items-start gap-0.5">
              {prompts.map((q) => (
                <Button
                  type="button"
                  className="h-auto px-0 py-0.5 text-left font-normal whitespace-normal text-info max-md:min-h-11"
                  key={q}
                  variant="link"
                  disabled={pending}
                  onClick={() => void ask(q)}
                >
                  {q}
                </Button>
              ))}
            </div>
          </div>
        )}
      </form>
    </section>
  );
}

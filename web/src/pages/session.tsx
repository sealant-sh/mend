import { InlineAlert } from "@mend/ui/components/banner";
import { Lump } from "@mend/ui/components/lump";
import { PromptInput } from "@mend/ui/components/prompt-input";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { newOperation } from "#/api/client.ts";
import type { SessionDetail, SessionSummary } from "#/api/generated.ts";
import { getSession, interruptTurn, sendPrompt } from "#/api/routes.ts";
import { ChangeView } from "#/components/change-view.tsx";
import { TerminalView } from "#/components/terminal-view.tsx";
import { SavesView } from "#/components/saves-view.tsx";
import { WaitsFor } from "#/components/waits-for.tsx";
import { ConversationView } from "#/components/conversation.tsx";
import { GitConsent } from "#/components/git-consent.tsx";
import { useInbox } from "#/components/inbox-provider.tsx";
import { PhoneBack, PhoneBackBar } from "#/components/phone-tabs.tsx";
import { NotFoundScreen, QueryError, QueryPending } from "#/components/route-screens.tsx";
import { type Choice, ModelPicker } from "#/components/model-picker.tsx";
import { SessionTitle } from "#/components/session-name.tsx";
import { lumpOf } from "#/components/sidebar-inbox.tsx";
import { busy, type Conversation, oldestOpen, type Turn } from "#/lib/conversation.ts";
import { loadDraft, saveDraft } from "#/lib/drafts.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { startedOf } from "#/lib/started.ts";
import { landingOf, type Reader, saveOf, stateWord } from "#/lib/inbox.ts";
import { useLiveSession } from "#/lib/use-live-session.ts";
import { useWide } from "#/lib/wide.ts";
import { failureWords, type Words } from "#/lib/words.ts";

/** The reasons a session waits that are about machines: the page says where it could run, and why not. */
const MACHINE_WAITS = new Set(["no_machine", "node_silent", "node_drained", "image_preparing", "image_failed"]);

/** The session page's tabs, in order. */
const VIEWS = ["conversation", "change", "saves", "terminal"] as const;
type View = (typeof VIEWS)[number];

/**
 * A session: its conversation, followed live from its record, and the composer. A prompt stays in
 * the composer until the server has taken it (202), under one operation id while it is unchanged,
 * so a send tried again makes one turn; an edit gets a new id. Losing the connection says so above
 * the conversation and never hides the composer or what it holds. Only the session's owner may
 * send, stop or answer (docs/blood-access.md); anyone else who sees it reads it.
 */

const AGENT_NAMES: Readonly<Record<string, string>> = { codex: "Codex", claude: "Claude Code" };

/** What the page says while it is not live: nothing for a live one. */
const streamWords = (status: string): string | null => {
  switch (status) {
    case "loading":
      return "Reading the conversation…";
    case "reconnecting":
      return "Reconnecting. The conversation shows what it had.";
    default:
      return null;
  }
};

/** The last turn: the one a stop stops. */
const lastTurn = (c: Conversation): Turn | undefined => [...c.turns.values()].at(-1);

export function SessionPage({ id, me }: { readonly id: string; readonly me: Reader }) {
  const inbox = useInbox();
  const s = inbox.sessions.get(id);
  // The session's own read, while the list hasn't it: a session just started reaches the list a
  // moment after its page opens, so only this read's answer makes it a missing one.
  const own = useQuery({ queryKey: ["session", id], queryFn: () => read(getSession(id)), enabled: s === undefined, retry: false });
  if (s !== undefined) return <SessionView s={s} me={me} />;
  if (own.isError) {
    const f = failureOf(own.error);
    // Not among those the person sees: as a missing one (docs/blood-access.md). Either way, a way back.
    if (f.kind === "refused" && (f.status === 404 || f.status === 403)) return <PhoneBackBar to="/" label="Inbox"><NotFoundScreen /></PhoneBackBar>;
    return (
      <PhoneBackBar to="/" label="Inbox">
        <div className="mx-auto w-full max-w-conversation px-5 py-10">
          <QueryError failure={f} what="the session" retry={() => void own.refetch()} retrying={own.isFetching} />
        </div>
      </PhoneBackBar>
    );
  }
  const started = startedOf(id);
  if (started === undefined && own.data === undefined) return <PhoneBackBar to="/" label="Inbox"><QueryPending what="the session" /></PhoneBackBar>;
  return <SessionStarting title={started?.title ?? own.data?.session.title ?? ""} project={started?.project ?? ""} agent={started?.agent ?? own.data?.session.agent ?? ""} starting={started !== undefined} />;
}

/**
 * A session the server has and the list hasn't yet: its header as it will be, what the person
 * typed, and Starting when this tab started it. The whole page follows as the list brings it.
 */
function SessionStarting({ title, project, agent, starting }: { readonly title: string; readonly project: string; readonly agent: string; readonly starting: boolean }) {
  const meta = [project, AGENT_NAMES[agent] ?? agent].filter((m) => m !== "").join(" · ");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-header shrink-0 items-center gap-2 border-b px-4 lg:px-6">
        <PhoneBack to="/" label="Inbox" />
        <Lump status={starting ? "run" : "idle"} />
        <div className="min-w-0">
          <h1 tabIndex={-1} data-page-title className="truncate text-lead font-semibold text-foreground outline-none">
            {title === "" ? "Untitled session" : title}
          </h1>
          {meta === "" ? null : <p className="truncate text-meta text-foreground-2">{meta}</p>}
        </div>
        <span className="ml-auto text-row whitespace-nowrap text-foreground-2">{starting ? "Starting" : ""}</span>
      </header>
      <div className="mx-auto w-full max-w-conversation px-5 py-6">
        <QueryPending what="the session" />
      </div>
    </div>
  );
}

function SessionView({ s, me }: { readonly s: SessionSummary; readonly me: Reader }) {
  const live = useLiveSession(s.id);
  const [view, setView] = useState<View>("conversation");
  // The change an ask to publish showed ("See the change"): the Change tab opens on it, and lists
  // it, until a tab is chosen again.
  const [asked, setAsked] = useState<{ readonly checkpoint: number; readonly savedAt: string } | null>(null);
  const show = (v: View) => {
    setView(v);
    setAsked(null);
    document.getElementById(`tab-${v}`)?.focus();
  };
  // Back from the change to the agent's ask it waits on: the conversation, at the ask's card.
  const answerIt = (landing: string) => {
    setView("conversation");
    setAsked(null);
    requestAnimationFrame(() => {
      const card = document.getElementById(`publish-${landing}`);
      card?.scrollIntoView({ block: "center" });
      card?.focus({ preventScroll: true });
    });
  };
  // The same function from one drawing to the next, so a request card isn't drawn again for it.
  const seeChange = useCallback((checkpoint: number, savedAt: string) => {
    setView("change");
    setAsked({ checkpoint, savedAt });
    document.getElementById("tab-change")?.focus();
  }, []);
  const c = live.conversation;
  const mine = s.owner_id === me.id;
  // A terminal is its owner's alone (docs/blood-terminals.md): nobody else is offered one.
  const views: ReadonlyArray<View> = mine ? VIEWS : VIEWS.filter((v) => v !== "terminal");
  // The terminal's tab, once opened for this session, stays mounted (hidden) until the session is left.
  const [terminalFor, setTerminalFor] = useState<string | null>(null);
  if (mine && view === "terminal" && terminalFor !== s.id) setTerminalFor(s.id);
  const keepTerminal = mine && terminalFor === s.id;
  // The workspace runs, saving as it goes: a terminal can open in it.
  const runs = s.save === "live" && s.state !== "stopped" && s.state !== "stopping";
  const landing = landingOf(s.landing);
  const said = streamWords(live.status);
  // It waits for a machine: where it could run says why, once, in place of the waiting words.
  const machineWait = s.state === "waiting" && MACHINE_WAITS.has(s.waiting_reason ?? "");
  const end = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState("");
  // While its name is renamed in the header, the field has the header's row.
  const [renaming, setRenaming] = useState(false);

  // A turn that ends is said once to a screen reader: not every piece of streaming text.
  const last = lastTurn(c);
  const lastEnded = last?.phase === "settled" ? `${last.id}:${last.outcome}` : "";
  useEffect(() => {
    if (lastEnded === "" || last === undefined) return;
    setSettled(last.outcome === "completed" ? "The agent finished its turn." : last.outcome === "failed" ? "The agent's turn failed." : "The turn stopped.");
  }, [lastEnded, last]);

  // Earlier turns put in front keep the turn the person was reading where it was, in every
  // browser: the scroller's own anchoring is off (Safari has none), and the page moves itself.
  const anchor = useRef<{ readonly el: Element; readonly top: number } | null>(null);
  const prepended = useRef<Conversation | null>(null);
  const showEarlier = () => {
    const scroller = end.current?.closest("[data-scroller]") ?? null;
    if (scroller !== null) {
      const shownFrom = scroller.getBoundingClientRect().top;
      const first = [...scroller.querySelectorAll("article")].find((a) => a.getBoundingClientRect().bottom > shownFrom);
      anchor.current = first === undefined ? null : { el: first, top: first.getBoundingClientRect().top };
    }
    live.loadEarlier();
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    if (a === null || live.reading === "reading") return;
    anchor.current = null;
    if (live.reading === "failed") return;
    prepended.current = c;
    const scroller = a.el.closest("[data-scroller]");
    if (scroller !== null && a.el.isConnected) scroller.scrollTop += a.el.getBoundingClientRect().top - a.top;
  }, [c, live.reading]);

  // Follow the newest part as it comes, unless the person has scrolled up to read; never for
  // earlier turns put in front.
  useEffect(() => {
    const el = end.current;
    if (el === null || prepended.current === c) return;
    const scroller = el.closest("[data-scroller]") ?? document.scrollingElement;
    if (scroller === null) return;
    const near = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
    if (near) el.scrollIntoView({ block: "end" });
  }, [c]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={cn("flex shrink-0 items-center gap-2 border-b px-4 lg:px-6", renaming ? "min-h-header py-1.5" : "h-header")}>
        <PhoneBack to="/" label="Inbox" />
        <Lump status={lumpOf(s, me)} />
        <SessionTitle
          key={s.id}
          s={s}
          mine={mine}
          onEditing={setRenaming}
          meta={
            <>
              {s.project_name} · {AGENT_NAMES[s.agent] ?? s.agent}
              {mine ? "" : ` · ${s.owner_name}`}
              {landing === null ? null : (
                <>
                  {" · "}
                  <span>{landing.words}</span>
                </>
              )}
            </>
          }
        />
        {renaming ? null : saveOf(s) === "not_saved" ? (
          // Work at risk: one press away from what is and isn't saved.
          <button type="button" onClick={() => show("saves")} className="ml-auto rounded-md text-row whitespace-nowrap text-warning underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:min-h-11">
            Work not saved
          </button>
        ) : (
          <span className={stateWord(s, me) === "Waiting on you" ? "ml-auto text-row whitespace-nowrap text-warning" : "ml-auto text-row whitespace-nowrap text-foreground-2"}>{stateWord(s, me)}</span>
        )}
      </header>
      <div role="tablist" aria-label="What to show" className="flex h-tab-strip shrink-0 items-end gap-1 border-b px-4 lg:px-6">
        {views.map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            id={`tab-${v}`}
            aria-selected={view === v}
            aria-controls={`panel-${v}`}
            onClick={() => {
              setView(v);
              setAsked(null);
            }}
            onKeyDown={(e) => {
              // The tabs' own keys: left and right move between them, round; Home and End to the ends.
              const at = views.indexOf(v);
              const next = e.key === "ArrowRight" ? views[(at + 1) % views.length] : e.key === "ArrowLeft" ? views[(at + views.length - 1) % views.length] : e.key === "Home" ? views[0] : e.key === "End" ? views[views.length - 1] : undefined;
              if (next === undefined) return;
              e.preventDefault();
              show(next);
            }}
            tabIndex={view === v ? 0 : -1}
            className={view === v ? "-mb-px h-9 border-b-2 border-foreground px-2 text-row font-medium text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:h-11" : "-mb-px h-9 border-b-2 border-transparent px-2 text-row text-foreground-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:h-11"}
          >
            {v === "conversation" ? "Conversation" : v === "saves" ? "Saves" : v === "terminal" ? "Terminal" : s.files > 0 ? `Change · ${s.files === 1 ? "1 file" : `${s.files} files`}` : "Change"}
          </button>
        ))}
      </div>
      {keepTerminal ? (
        // Kept once opened, hidden on another tab, never moved: its shells run on, and only a
        // terminal's × ends one. Leaving the session leaves them running, detached.
        <div role="tabpanel" id="panel-terminal" aria-labelledby="tab-terminal" hidden={view !== "terminal"} className="min-h-0 flex-1">
          <TerminalView key={s.id} session={s.id} runs={runs} working={runs && s.state === "running" && last?.phase === "running"} onConversation={() => show("conversation")} />
        </div>
      ) : null}
      {view === "saves" ? (
        <div role="tabpanel" id="panel-saves" aria-labelledby="tab-saves" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-settings px-4 pt-6 pb-8 lg:px-6">
            {/* Read again on a save's or a workspace's event, or when the session's save moves on. */}
            <SavesView
              session={s.id}
              projectId={s.project_id}
              mine={mine}
              owner={s.owner_name}
              refresh={`${c.savesSeq}:${s.save}`}
              onTell={(text) => {
                // Into the composer's draft, unsent, after what the person had written there.
                const had = loadDraft(me.id, s.id).trim();
                saveDraft(me.id, had === "" ? text : `${had}\n\n${text}`, s.id);
                show("conversation");
              }}
            />
          </div>
        </div>
      ) : view === "terminal" && mine ? null : view === "change" ? (
        <div role="tabpanel" id="panel-change" aria-labelledby="tab-change" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-settings px-4 pt-6 pb-8 lg:px-6">
            <ChangeView session={s.id} conversation={c} projectId={s.project_id} mine={mine} landing={s.landing} asked={asked} ownerName={s.owner_name} onConversation={answerIt} />
          </div>
        </div>
      ) : (
      <>
      <div role="tabpanel" id="panel-conversation" aria-labelledby="tab-conversation" data-scroller className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]">
        <div className="mx-auto grid w-full max-w-conversation gap-4 px-4 pt-6 pb-4 lg:px-6">
          {machineWait ? <WaitsFor session={s.id} waiting={c.waiting?.words ?? ""} /> : null}
          {said === null ? null : (
            <p role="status" className="text-meta text-foreground-2">
              {said}
            </p>
          )}
          {live.status === "broken" && live.words !== null ? (
            <InlineAlert title={live.words.title} role="alert">
              {live.words.detail}
            </InlineAlert>
          ) : null}
          {live.status === "gone" ? (
            <InlineAlert title="This session is gone." role="alert">
              It was deleted, or you no longer see its project.
            </InlineAlert>
          ) : null}
          {live.earlier ? (
            <div className="grid justify-items-center gap-1">
              <Button variant="outline" size="sm" className="max-lg:h-11" disabled={live.reading === "reading"} onClick={showEarlier}>
                {live.reading === "reading" ? "Reading earlier turns…" : "Show earlier turns"}
              </Button>
              {live.reading === "failed" ? <p className="text-meta text-warning">The earlier turns couldn't be read. Try again.</p> : null}
            </div>
          ) : null}
          {live.status === "loading" ? null : c.entries.length === 0 ? (
            <p className="text-row text-foreground-2">No prompts yet. {mine ? "Send the first below." : `${s.owner_name} hasn't sent one yet.`}</p>
          ) : (
            <ConversationView conversation={c} of={{ id: s.id, owner: mine, ownerName: s.owner_name, onSeeChange: seeChange, landed: c.landed }} />
          )}
          {/* The Git login question is the owner's alone, where the prompt waits; anyone else reads the words it waits with. */}
          {mine && s.waiting_on === "git_consent" ? (
            <GitConsent projectId={s.project_id} />
          ) : c.waiting === null || machineWait ? null : (
            <p role="status" className="text-meta text-foreground-2">
              {c.waiting.words}
            </p>
          )}
          {c.waiting === null && last !== undefined && last.phase === "running" && last.step !== "" && last.parts.length === 0 ? (
            <p role="status" className="text-meta text-foreground-2">
              {last.step}…
            </p>
          ) : null}
          <div ref={end} />
          {/* Said once when a turn ends, for a screen reader; the page shows it as it happens. */}
          <p aria-live="polite" className="sr-only">
            {settled}
          </p>
        </div>
      </div>
      <div className="mx-auto w-full max-w-conversation px-4 pb-4 lg:px-6">
        {mine ? <Composer key={s.id} s={s} person={me.id} conversation={c} /> : <p className="rounded-xl border px-4 py-3 text-row text-foreground-2">Only {s.owner_name} can send prompts to this session. You see it as it goes.</p>}
      </div>
      </>
      )}
    </div>
  );
}

function Composer({ s, person, conversation }: { readonly s: SessionSummary; readonly person: string; readonly conversation: Conversation }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState(() => loadDraft(person, s.id));
  const [op, setOp] = useState<{ readonly text: string; readonly model: string; readonly effort: string; readonly id: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  // A stop's id is the turn's it was made for: one tried again for that turn goes under it, and a
  // stop for another turn gets its own, or the server would answer it with the first stop's "done".
  const [stopOp, setStopOp] = useState<{ readonly turn: string; readonly id: string } | null>(null);
  const [stopFailure, setStopFailure] = useState<Words | null>(null);
  // The kit's field empties itself as it submits; the prompt stays until the server took it, so
  // that one emptying, straight after a submit, is not taken.
  const submitted = useRef(false);
  useEffect(() => saveDraft(person, text, s.id), [person, text, s.id]);
  const running = busy(conversation);
  // A stop stops the oldest open turn: a queued one is taken back before it is sent.
  const target = oldestOpen(conversation);
  const stopping = target?.phase === "stopping";
  const takeBack = target?.phase === "queued";
  const wide = useWide();
  // What its next turn runs on: the session's, as its start or latest prompt chose, until the
  // person picks another here; a prompt sends only what changed.
  const detail = useQuery({ queryKey: ["session", s.id], queryFn: () => read(getSession(s.id)), retry: false });
  const current: Choice = { model: detail.data?.session.model ?? "", effort: detail.data?.session.effort ?? "" };
  const [picked, setPicked] = useState<Choice | null>(null);
  const choice = picked ?? current;

  const send = async (value: string) => {
    const t = value.trim();
    if (pending || t === "") return;
    // One id for this prompt and choice, however many times it is tried; an edit or another choice gets a new id.
    const sameOp = op !== null && op.text === value && op.model === choice.model && op.effort === choice.effort;
    const id = sameOp ? op.id : newOperation();
    setOp({ text: value, model: choice.model, effort: choice.effort, id });
    setPending(true);
    setFailure(null);
    const changed = { ...(choice.model === current.model ? {} : { model: choice.model }), ...(choice.effort === current.effort ? {} : { effort: choice.effort }) };
    const r = await sendPrompt(s.id, t, id, changed);
    setPending(false);
    if (r.ok) {
      setText("");
      setOp(null);
      // Now the session's own: update the cached detail so the picker doesn't flash back while it re-reads.
      if (picked !== null) {
        const sent = picked;
        const had = queryClient.getQueryData<SessionDetail>(["session", s.id]) !== undefined;
        queryClient.setQueryData<SessionDetail>(["session", s.id], (old) => (old === undefined ? old : { ...old, session: { ...old.session, model: sent.model, effort: sent.effort } }));
        if (had) setPicked(null);
        void queryClient.invalidateQueries({ queryKey: ["session", s.id] }).then(() => {
          if (!had && queryClient.getQueryData<SessionDetail>(["session", s.id]) !== undefined) setPicked((p) => (p === sent ? null : p));
        });
      }
      return;
    }
    setFailure(failureWords(r.failure, "Sending the prompt"));
  };

  const stop = async () => {
    if (target === undefined) return;
    const id = stopOp !== null && stopOp.turn === target.id ? stopOp.id : newOperation();
    setStopOp({ turn: target.id, id });
    setStopFailure(null);
    const r = await interruptTurn(s.id, id);
    if (r.ok) {
      setStopOp(null);
      return;
    }
    setStopFailure(failureWords(r.failure, takeBack ? "Taking the prompt back" : "Stopping the turn"));
  };

  return (
    <div className="grid gap-2">
      {failure === null ? null : (
        <InlineAlert title="The prompt wasn't sent." role="alert">
          {failure.detail} It is kept below; send it again when you're ready.
        </InlineAlert>
      )}
      {stopFailure === null ? null : (
        <InlineAlert title={stopFailure.title} role="alert">
          {stopFailure.detail}
        </InlineAlert>
      )}
      {running ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-meta text-foreground-2">{stopping ? "Stopping the turn…" : takeBack ? "Its prompt hasn't been sent yet." : "A prompt you send now runs after this turn."}</p>
          <Button variant="outline" size="sm" className="max-lg:h-11" disabled={stopping} onClick={() => void stop()}>
            {takeBack ? "Take back prompt" : "Stop turn"}
          </Button>
        </div>
      ) : null}
      <PromptInput
        size={wide ? "default" : "touch"}
        label="Message to the agent"
        placeholder={running ? "Queue the next prompt" : "Reply to the agent"}
        harness={AGENT_NAMES[s.agent] ?? s.agent}
        model={<ModelPicker agent={s.agent} value={choice} onChange={setPicked} size={wide ? "default" : "touch"} compact={!wide} disabled={pending} />}
        value={text}
        onValueChange={(next) => {
          if (submitted.current && next === "") {
            submitted.current = false;
            return;
          }
          submitted.current = false;
          setText(next);
        }}
        onSubmit={() => {
          submitted.current = true;
          void send(text);
        }}
        blocked={pending}
      />
    </div>
  );
}

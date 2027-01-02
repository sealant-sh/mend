import { CopyField } from "@mend/ui/components/copy-field";
import { TraceRow, type TraceTone } from "@mend/ui/components/trace-row";
import { Message, MessageContent } from "@mend/ui/components/ui/message";
import { UserMessage } from "@mend/ui/components/user-message";
import { cn } from "@mend/ui/lib/utils";
import { BrainIcon, CircleDotIcon, FilePenIcon, ListTodoIcon, type LucideIcon, SquareTerminalIcon, WrenchIcon } from "lucide-react";

import { cardedLandings, type Conversation, type Item, type Landed, modelWords, type Note, type Turn } from "#/lib/conversation.ts";

import { RequestCard } from "./request-card.tsx";
import { RichText } from "./rich-text.tsx";

/** The session a conversation is of: whose requests the owner answers. */
export interface Of {
  readonly id: string;
  readonly owner: boolean;
  readonly ownerName: string;
  /** Opens the session's change at a checkpoint: an ask to publish shows what it would publish. */
  readonly onSeeChange?: ((checkpoint: number, savedAt: string) => void) | undefined;
  /** How each landing ended, by its id: an ask to publish says what came of its push. */
  readonly landed?: ReadonlyMap<string, Landed> | undefined;
}

/**
 * A session's conversation as main's web app draws it (`agent-turn.tsx`): each turn's prompt as the
 * person's message, then the agent's reply, its text and its steps in the order they came, and how
 * the turn ended; between turns, what else happened to the session. Text is shown as the agent
 * wrote it, never as HTML.
 */

const ICONS: Readonly<Record<string, LucideIcon>> = {
  command: SquareTerminalIcon,
  file_change: FilePenIcon,
  tool_call: WrenchIcon,
  reasoning: BrainIcon,
  plan: ListTodoIcon,
};

/** What a step did, in a verb and, for a command or a file, the thing itself in mono. */
const stepLine = (item: Item): { readonly title: string; readonly code?: string } => {
  switch (item.kind) {
    case "command":
      return { title: "Ran", code: item.title === "" ? "a command" : item.title };
    case "file_change":
      return { title: "Edited", code: item.title === "" ? "files" : item.title };
    case "tool_call":
      return { title: item.title === "" ? "Used a tool" : item.title };
    case "reasoning":
      return { title: "Thought" };
    case "plan":
      return { title: "Planned" };
    default:
      // A step no version of Mend knows: the agent's own name for it.
      return { title: item.title !== "" ? item.title : item.agentType !== "" ? item.agentType : "A step" };
  }
};

const stepEnd = (item: Item): { readonly tone: TraceTone; readonly words: string } => {
  if (item.failed) return { tone: "error", words: "failed" };
  if (!item.done) return { tone: "running", words: "running" };
  return { tone: "none", words: "" };
};

function Step({ item }: { readonly item: Item }) {
  const Icon = ICONS[item.kind] ?? CircleDotIcon;
  const line = stepLine(item);
  const end = stepEnd(item);
  const body =
    item.text === "" ? undefined : (
      <>
        <pre className="max-h-80 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap text-foreground">{item.text}</pre>
        {item.cut ? <p className="mt-1 text-meta text-foreground-2">Cut to fit: Mend keeps only the first part of a step's output.</p> : null}
      </>
    );
  return (
    <TraceRow tone={end.tone} icon={<Icon aria-hidden />} title={line.title} {...(line.code === undefined ? {} : { code: line.code })} {...(end.words === "" ? {} : { description: end.words })}>
      {body}
    </TraceRow>
  );
}

/** How a turn stands, under its reply: nothing once it completed. */
const turnEnd = (t: Turn): { readonly words: string; readonly tone: "plain" | "warning" } | null => {
  switch (t.phase) {
    case "queued":
      return { words: "Queued.", tone: "plain" };
    case "running":
      return null;
    case "stopping":
      return { words: "Stopping…", tone: "plain" };
    case "settled":
      if (t.outcome === "completed") return null;
      if (t.outcome === "interrupted") return { words: t.reason === "" ? "Stopped before it finished." : `${t.reason.charAt(0).toUpperCase()}${t.reason.slice(1)}${/[.!?]$/.test(t.reason) ? "" : "."}`, tone: "plain" };
      if (t.outcome === "failed") return { words: t.reason === "" ? "The turn failed." : `The turn failed: ${t.reason}`, tone: "warning" };
      return { words: `The turn ended: ${t.outcome}.`, tone: "plain" };
  }
};

export function TurnView({ turn, of, before }: { readonly turn: Turn; readonly of: Of; readonly before?: Turn | undefined }) {
  const end = turnEnd(turn);
  // A message item is the reply's text again, which streams as text: shown once.
  const parts = turn.parts.filter((p) => p.kind !== "item" || turn.items.get(p.id)?.kind !== "message");
  return (
    <article aria-label={`Turn ${turn.ordinal}`} className="grid gap-4">
      <UserMessage>
        <p className="whitespace-pre-wrap">{turn.prompt}</p>
      </UserMessage>
      {parts.length === 0 && end === null ? null : (
        <Message>
          <MessageContent className="gap-2">
            {parts.map((p, i) => {
              if (p.kind === "text") return <RichText key={`t${i}`} text={p.text} />;
              if (p.kind === "request") {
                const r = turn.requests.get(p.id);
                return r === undefined ? null : <RequestCard key={`r${p.id}`} sessionId={of.id} request={r} owner={of.owner} ownerName={of.ownerName} onSeeChange={of.onSeeChange} landed={r.publish === null ? undefined : of.landed?.get(r.publish.landing)} />;
              }
              const item = turn.items.get(p.id);
              return item === undefined ? null : <Step key={`i${p.id}`} item={item} />;
            })}
            {end === null ? null : <p className={cn("text-meta", end.tone === "warning" ? "text-warning" : "text-foreground-2")}>{end.words}</p>}
            {modelWords(turn, before) === "" ? null : <p className="text-meta text-foreground-2">{modelWords(turn, before)}</p>}
          </MessageContent>
        </Message>
      )}
    </article>
  );
}

export function NoteLine({ note }: { readonly note: Note }) {
  const words = <p className={cn("text-center text-meta", note.tone === "warning" ? "text-warning" : "text-foreground-2")}>{note.words}</p>;
  if (note.command === "") return words;
  // The command that helps, whole, with one press to copy it: it is pasted as it is.
  return (
    <div className="flex flex-col items-center gap-1.5">
      {words}
      <CopyField value={note.command} label="Copy command" className="w-full max-w-xl" />
    </div>
  );
}

/** The turn before entry `i` that said what it ran on: what a turn's model line is told against. */
const ranBefore = (c: Conversation, i: number): Turn | undefined => {
  for (let k = i - 1; k >= 0; k -= 1) {
    const e = c.entries[k];
    if (e?.kind !== "turn") continue;
    const t = c.turns.get(e.id);
    if (t !== undefined && t.ranModel !== "") return t;
  }
  return undefined;
};

export function ConversationView({ conversation, of }: { readonly conversation: Conversation; readonly of: Of }) {
  // An agent's landing ends on its card ("Pushed mend/fix-login to …"): its note would say it twice.
  // A person's landing has no card, and keeps its note.
  const carded = cardedLandings(conversation);
  return (
    <div className="grid gap-6">
      {conversation.entries.map((e, i) => {
        if (e.kind === "note") return e.note.landing !== undefined && carded.has(e.note.landing) ? null : <NoteLine key={`n${e.note.seq}`} note={e.note} />;
        const turn = conversation.turns.get(e.id);
        return turn === undefined ? null : <TurnView key={e.id} turn={turn} of={of} before={ranBefore(conversation, i)} />;
      })}
    </div>
  );
}

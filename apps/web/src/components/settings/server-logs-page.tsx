import type { ServerLogLine } from "@mend/api-contracts/server-log-events";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@mend/ui/components/ui/select";
import { createToastManager, Toaster } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { CopyIcon, DownloadIcon, PauseIcon, PlayIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import type { OperatorLaunchDto } from "#/lib/api";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import {
  elapsedWords,
  failureSentence,
  type LaunchFilter,
  LEVEL_CHOICES,
  type LevelChoice,
  launchWords,
  lineTime,
  linesText,
  matchesLine,
  PROCESS_CHOICES,
  shownMessage,
  type ProcessChoice,
  useServerLog,
} from "#/lib/server-logs";
import { type TrpcProxy, useTRPC } from "#/lib/trpc";

import { SettingSection } from "./setting-row.tsx";
import { SettingsPage } from "./settings-page.tsx";

/** The page's own toasts: copied, downloaded. */
const toasts = createToastManager();
const say = (description: string) => toasts.add({ description });

/** The launches under way, read again every few seconds while the page is open. */
export const launchesOptions = (trpc: TrpcProxy) =>
  trpc.operator.launches.queryOptions(undefined, { refetchInterval: 5_000, retry: false });

/** Lines drawn at once; the rest are kept, and Copy and Download take them all. */
const LINES_SHOWN = 2_000;

/**
 * Settings → Server → Logs: what the server's processes print, for its operators. The workspaces
 * starting now come first, each a way to narrow the lines to its launch; then the lines, live,
 * with a process, a level and words to look for. Pause holds the view still while lines keep
 * arriving; Copy and Download take the lines that match. The server removes secrets before it
 * keeps a line.
 */
export function ServerLogsPage() {
  const phone = usePhone();
  const [launch, setLaunch] = useState<LaunchFilter | null>(null);
  return (
    <Toaster toastManager={toasts} size={phone ? "touch" : "default"}>
      <SettingsPage
        page="s-logs"
        intro="What the server's processes print, as they print it. Mend removes secrets before it keeps a line, and keeps about the last 4 MB of each process."
      >
        <Launches selected={launch} onSelect={setLaunch} />
        <Lines launch={launch} onClearLaunch={() => setLaunch(null)} phone={phone} />
      </SettingsPage>
    </Toaster>
  );
}

function Launches({
  selected,
  onSelect,
}: {
  readonly selected: LaunchFilter | null;
  readonly onSelect: (launch: LaunchFilter) => void;
}) {
  const trpc = useTRPC();
  const launches = useQuery(launchesOptions(trpc));
  const now = new Date();
  return (
    <SettingSection
      title="Workspaces starting"
      count={launches.status === "success" ? launches.data.length : undefined}
      description="Sessions getting their workspace ready, in every organization on this server."
    >
      {launches.status === "pending" ? (
        <p className="border-b border-border py-3.5 text-row text-muted-foreground max-lg:px-4">
          Reading…
        </p>
      ) : launches.status === "error" ? (
        <div className="flex items-center gap-3 border-b border-border py-3.5 text-row max-lg:px-4">
          <p className="min-w-0 flex-1 text-muted-foreground">
            Mend couldn't read the launches.{" "}
            {failureWords(launches.error, "Check your connection and try again.")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void launches.refetch()}>
            Try again
          </Button>
        </div>
      ) : launches.data.length === 0 ? (
        <p className="border-b border-border py-3.5 text-row text-muted-foreground max-lg:px-4">
          No workspace is starting.
        </p>
      ) : (
        <ul aria-label="Workspaces starting">
          {launches.data.map((each) => (
            <LaunchRow
              key={each.sessionId}
              launch={each}
              now={now}
              selected={selected?.sessionId === each.sessionId}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </SettingSection>
  );
}

function LaunchRow({
  launch,
  now,
  selected,
  onSelect,
}: {
  readonly launch: OperatorLaunchDto;
  readonly now: Date;
  readonly selected: boolean;
  readonly onSelect: (launch: LaunchFilter) => void;
}) {
  const name = launch.workspaceId ?? launch.sessionId;
  return (
    <li className="flex items-center gap-4 border-b border-border py-3 max-lg:flex-col max-lg:items-stretch max-lg:gap-2 max-lg:px-4">
      <div className="min-w-0 flex-1">
        <p className="truncate">
          <span className="font-mono text-meta">{name}</span>
          {launch.organizationName === null ? null : (
            <span className="text-muted-foreground"> · {launch.organizationName}</span>
          )}
        </p>
        <p className="mt-0.5 text-row text-muted-foreground">
          {launchWords(launch.phase)} · {elapsedWords(launch.since, now)}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-lg:h-11"
        aria-pressed={selected}
        onClick={() => onSelect({ workspaceId: launch.workspaceId, sessionId: launch.sessionId })}
      >
        {selected ? "Showing its lines" : "Show its lines"}
      </Button>
    </li>
  );
}

function Lines({
  launch,
  onClearLaunch,
  phone,
}: {
  readonly launch: LaunchFilter | null;
  readonly onClearLaunch: () => void;
  readonly phone: boolean;
}) {
  const [process, setProcess] = useState<ProcessChoice>("all");
  const [level, setLevel] = useState<LevelChoice>("all");
  const [search, setSearch] = useState("");
  // The lines as they stood when Pause was pressed; null while following.
  const [frozen, setFrozen] = useState<ReadonlyArray<ServerLogLine> | null>(null);
  const { state, retry } = useServerLog(process);

  const held = frozen ?? state.lines;
  const filter = { level, search, launch };
  const matching = held.filter((line) => matchesLine(line, filter));
  const shown = matching.length > LINES_SHOWN ? matching.slice(-LINES_SHOWN) : matching;
  const last = frozen?.at(-1);
  const arrived =
    frozen === null
      ? 0
      : state.lines.length - 1 - (last === undefined ? -1 : state.lines.lastIndexOf(last));

  const copy = () => {
    if (!navigator.clipboard) {
      say("The browser didn't allow copying. Use Download instead.");
      return;
    }
    navigator.clipboard.writeText(linesText(matching)).then(
      () => say(`Copied ${matching.length} ${matching.length === 1 ? "line" : "lines"}.`),
      () => say("The browser didn't allow copying. Use Download instead."),
    );
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${linesText(matching)}\n`], { type: "text/plain" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `mend-server-logs-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <SettingSection title="Lines">
      <div className="flex flex-wrap items-center gap-2 py-3 max-lg:px-4">
        <Select
          value={process}
          onValueChange={(next) => {
            const choice = PROCESS_CHOICES.find((each) => each.value === next);
            if (choice !== undefined) {
              setFrozen(null);
              setProcess(choice.value);
            }
          }}
        >
          <SelectTrigger
            aria-label="Process"
            className={cn("w-44 max-lg:flex-1", phone ? "h-11" : "h-8")}
          >
            <SelectValue>
              {(value: string) => PROCESS_CHOICES.find((each) => each.value === value)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            {PROCESS_CHOICES.map((each) => (
              <SelectItem key={each.value} value={each.value}>
                {each.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={level}
          onValueChange={(next) => {
            const choice = LEVEL_CHOICES.find((each) => each.value === next);
            if (choice !== undefined) setLevel(choice.value);
          }}
        >
          <SelectTrigger
            aria-label="Level"
            className={cn("w-44 max-lg:flex-1", phone ? "h-11" : "h-8")}
          >
            <SelectValue>
              {(value: string) => LEVEL_CHOICES.find((each) => each.value === value)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            {LEVEL_CHOICES.map((each) => (
              <SelectItem key={each.value} value={each.value}>
                {each.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          type="search"
          aria-label="Search lines"
          placeholder="Search lines"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className={cn("min-w-36 flex-1 max-lg:basis-full", phone ? "h-11" : "h-8")}
        />
        <div className="flex items-center gap-1 max-lg:w-full max-lg:*:flex-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-lg:h-11"
            onClick={() => setFrozen(frozen === null ? state.lines : null)}
          >
            {frozen === null ? <PauseIcon aria-hidden /> : <PlayIcon aria-hidden />}
            {frozen === null ? "Pause" : "Follow"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-lg:h-11"
            disabled={matching.length === 0}
            onClick={copy}
          >
            <CopyIcon aria-hidden />
            Copy
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-lg:h-11"
            disabled={matching.length === 0}
            onClick={download}
          >
            <DownloadIcon aria-hidden />
            Download
          </Button>
        </div>
      </div>
      {launch === null ? null : (
        <p className="pb-3 text-row text-foreground-2 max-lg:px-4">
          Showing the lines of{" "}
          <span className="font-mono text-meta">{launch.workspaceId ?? launch.sessionId}</span> only
          ·{" "}
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 text-row"
            onClick={onClearLaunch}
          >
            Show all lines
          </Button>
        </p>
      )}
      <LogView
        lines={shown}
        follow={frozen === null}
        body={
          state.failure !== null ? (
            <div className="flex flex-col items-start gap-2">
              <p>{failureSentence(state.failure)}</p>
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Try again
              </Button>
            </div>
          ) : state.unavailable !== null ? (
            state.unavailable
          ) : !state.caughtUp && held.length === 0 ? (
            "Reading the logs…"
          ) : held.length === 0 ? (
            "No lines yet."
          ) : matching.length === 0 ? (
            "No lines match."
          ) : null
        }
      />
      <p className="flex flex-wrap justify-between gap-x-4 pt-2 text-meta text-muted-foreground max-lg:px-4">
        <span role="status">
          {state.failure !== null || state.unavailable !== null
            ? "Stopped"
            : frozen === null
              ? state.caughtUp
                ? "Following"
                : "Reading"
              : `Paused · ${arrived} new ${arrived === 1 ? "line" : "lines"}`}
          {matching.length > shown.length
            ? ` · showing the last ${shown.length} of ${matching.length} lines`
            : ""}
        </span>
        <span>Times are in your time zone.</span>
      </p>
    </SettingSection>
  );
}

/** Each line's key: lines carry no id, and one line is one object for as long as it is kept. */
const lineKeys = new WeakMap<ServerLogLine, number>();
let nextLineKey = 0;
const lineKey = (line: ServerLogLine): number => {
  let key = lineKeys.get(line);
  if (key === undefined) {
    nextLineKey += 1;
    key = nextLineKey;
    lineKeys.set(line, key);
  }
  return key;
};

/** The lines, in mono, the newest at the bottom; kept scrolled to it while following. */
function LogView({
  lines,
  follow,
  body,
}: {
  readonly lines: ReadonlyArray<ServerLogLine>;
  readonly follow: boolean;
  /** What to say instead of lines: reading, none yet, a failure. */
  readonly body: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  // Scrolling to the newest line is the DOM's to do once the lines are drawn.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (follow && element !== null) element.scrollTop = element.scrollHeight;
  }, [lines, follow]);
  return (
    <div
      ref={scroller}
      role="log"
      aria-label="Server logs"
      aria-live="off"
      className="max-h-128 min-h-40 overflow-y-auto border-y border-border font-mono text-meta"
    >
      {body !== null ? (
        <div className="px-1 py-6 text-center font-sans text-row text-muted-foreground max-lg:px-4">
          {body}
        </div>
      ) : (
        lines.map((line) => <LogLine key={lineKey(line)} line={line} />)
      )}
    </div>
  );
}

function LogLine({ line }: { readonly line: ServerLogLine }) {
  return (
    <div className="grid grid-cols-[7rem_9.5rem_3rem_minmax(0,1fr)] gap-3 px-1 leading-5 hover:bg-selection-inset max-lg:grid-cols-[auto_auto_1fr] max-lg:gap-x-2 max-lg:px-4 max-lg:py-1">
      <time dateTime={line.time} className="text-faint">
        {lineTime(line.time)}
      </time>
      <span className="truncate text-muted-foreground">{line.service}</span>
      <span className={line.level === "error" ? "text-destructive" : "text-muted-foreground"}>
        {line.level}
      </span>
      <span className="break-words whitespace-pre-wrap text-foreground max-lg:col-span-3">
        {shownMessage(line.message)}
      </span>
    </div>
  );
}

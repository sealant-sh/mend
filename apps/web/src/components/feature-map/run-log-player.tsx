import type { ProofRunLog } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import {
  CheckCircle2Icon,
  CopyIcon,
  MinusCircleIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  TerminalIcon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Inline worker / CLI / daemon run-log replay player matching Doop V2-5 / U5. */
export function RunLogPlayer({
  runLog,
  className,
}: {
  runLog: ProofRunLog;
  className?: string | undefined;
}) {
  const [playing, setPlaying] = useState(false);
  const [activeIndex, setActiveIndex] = useState(runLog.steps.length - 1);
  const [fast, setFast] = useState(false);
  const [copied, setCopied] = useState(false);

  const passedCount = runLog.steps.filter((s) => s.status === "ok").length;
  const failedCount = runLog.steps.filter((s) => s.status === "fail").length;
  const ok = runLog.exitCode === 0 && failedCount === 0;

  useEffect(() => {
    if (!playing) return;
    if (activeIndex >= runLog.steps.length - 1) {
      setPlaying(false);
      return;
    }
    const nextStep = runLog.steps[activeIndex + 1];
    const delay = Math.max(
      250,
      Math.min(1800, Math.round((nextStep?.durationMs ?? 600) / (fast ? 2 : 1))),
    );
    const timer = window.setTimeout(() => {
      setActiveIndex((idx) => Math.min(runLog.steps.length - 1, idx + 1));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playing, activeIndex, runLog.steps, fast]);

  function togglePlay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (activeIndex >= runLog.steps.length - 1) setActiveIndex(0);
    setPlaying(true);
  }

  function restart() {
    setActiveIndex(0);
    setPlaying(true);
  }

  async function copyLog() {
    const lines = [
      `$ ${runLog.command}`,
      ...runLog.steps.map(
        (s) =>
          `[${s.status.toUpperCase()}] ${s.label} (${formatDuration(s.durationMs)})${s.output ? `\n  ${s.output}` : ""}`,
      ),
      `exit ${runLog.exitCode} · ${formatDuration(runLog.durationMs)}`,
    ];
    if (!navigator.clipboard) return;
    await navigator.clipboard.writeText(lines.join("\n"));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  const visibleSteps = runLog.steps.slice(0, activeIndex + 1);

  return (
    <div
      className={cn(
        "grid w-full max-w-full min-w-0 overflow-hidden rounded-lg border bg-background",
        className,
      )}
    >
      {/* Command header */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-2 text-2xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <code
            title={runLog.command}
            className="min-w-0 flex-1 truncate font-mono text-foreground"
          >
            $ {runLog.command}
          </code>
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono">
          {runLog.environment && (
            <span className="text-muted-foreground">{runLog.environment}</span>
          )}
          <span className={ok ? "font-medium text-success" : "font-medium text-destructive"}>
            {ok
              ? `Passed · ${passedCount}/${runLog.steps.length}`
              : `Failed · exit ${runLog.exitCode}`}
          </span>
          <span className="text-muted-foreground">{formatDuration(runLog.durationMs)}</span>
        </div>
      </div>

      {/* Assertion steps timeline */}
      <ol className="min-w-0 divide-y font-mono text-2xs">
        {visibleSteps.map((step, index) => {
          const isCurrent = index === activeIndex;
          return (
            <li
              key={`${step.label}:${step.durationMs}:${step.status}:${step.output ?? ""}`}
              className={cn(
                "grid min-w-0 gap-1 px-3 py-2 transition-colors",
                isCurrent && playing && "bg-info/10",
              )}
            >
              <div className="flex min-w-0 items-start justify-between gap-3">
                <span className="flex min-w-0 flex-1 items-start gap-2">
                  {step.status === "ok" ? (
                    <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success" />
                  ) : step.status === "fail" ? (
                    <XCircleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                  ) : (
                    <MinusCircleIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 wrap-anywhere text-foreground">{step.label}</span>
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {formatDuration(step.durationMs)}
                </span>
              </div>
              {step.output && (
                <pre className="ml-5 max-w-full min-w-0 overflow-x-auto whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                  {step.output}
                </pre>
              )}
            </li>
          );
        })}
      </ol>

      {/* Replay controls & scrubber */}
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-t bg-muted/40 px-3 py-2 text-2xs">
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            aria-label={playing ? "Pause run log replay" : "Replay run log"}
            onClick={togglePlay}
          >
            {playing ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
            <span className="ml-1">{playing ? "Pause" : "Replay"}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            aria-label="Restart run log replay"
            onClick={restart}
          >
            <RotateCcwIcon className="size-3.5" />
          </Button>
          <span className="font-mono text-muted-foreground">
            Step {activeIndex + 1}/{runLog.steps.length}
          </span>
        </div>

        <input
          type="range"
          aria-label="Run log step scrubber"
          min={0}
          max={Math.max(0, runLog.steps.length - 1)}
          value={activeIndex}
          onChange={(e) => {
            setPlaying(false);
            setActiveIndex(Number(e.target.value));
          }}
          className="h-1.5 min-w-16 flex-1 cursor-pointer accent-primary"
        />

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 font-mono text-2xs"
            aria-label="Replay speed"
            onClick={() => setFast((v) => !v)}
          >
            {fast ? "2×" : "1×"}
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => void copyLog()}>
            <CopyIcon className="size-3" />
            <span className="ml-1">{copied ? "Copied" : "Copy"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

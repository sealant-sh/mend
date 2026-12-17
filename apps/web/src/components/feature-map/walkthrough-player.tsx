import type { ProofVideoChapter } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import { PauseIcon, PlayIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

function formatClock(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const SPEEDS = [1, 1.5, 2] as const;
const NO_CHAPTERS: readonly ProofVideoChapter[] = [];

export interface SeekRequest {
  readonly atMs: number;
  readonly nonce: number;
}

/** Inline chaptered walkthrough video player matching Doop V2-1 / U3 / U6. */
export function WalkthroughPlayer({
  src,
  title,
  durationMs,
  chapters = NO_CHAPTERS,
  seekRequest,
  className,
}: {
  src: string;
  title: string;
  durationMs: number;
  chapters?: readonly ProofVideoChapter[] | undefined;
  seekRequest?: SeekRequest | null | undefined;
  className?: string | undefined;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [totalMs, setTotalMs] = useState(durationMs);
  const [speedIndex, setSpeedIndex] = useState(0);

  const sortedChapters = [...chapters].toSorted((a, b) => a.atMs - b.atMs);
  const activeChapter = sortedChapters.findLast((ch) => ch.atMs <= currentMs);
  const effectiveTotal = Math.max(1, totalMs || durationMs);

  useEffect(() => {
    if (!seekRequest) return;
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, seekRequest.atMs / 1000);
    setCurrentMs(seekRequest.atMs);
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [seekRequest]);

  function togglePlay() {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play();
    } else {
      el.pause();
    }
  }

  function seekTo(ms: number) {
    const clamped = Math.max(0, Math.min(effectiveTotal, ms));
    const el = videoRef.current;
    if (el) el.currentTime = clamped / 1000;
    setCurrentMs(clamped);
  }

  function cycleSpeed() {
    const nextIdx = (speedIndex + 1) % SPEEDS.length;
    const rate = SPEEDS[nextIdx] ?? 1;
    setSpeedIndex(nextIdx);
    if (videoRef.current) videoRef.current.playbackRate = rate;
  }

  const speed = SPEEDS[speedIndex] ?? 1;

  return (
    <div className={cn("grid min-w-0 gap-2.5", className)}>
      <div className="relative overflow-hidden rounded-lg border bg-background">
        {activeChapter && (
          <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 rounded-md border border-border bg-background/90 px-2 py-0.5 text-2xs font-medium text-foreground shadow-card">
            {formatClock(activeChapter.atMs)} · {activeChapter.label}
          </div>
        )}
        <video
          ref={videoRef}
          src={src}
          playsInline
          preload="metadata"
          aria-label={title}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onLoadedMetadata={(e) => {
            const dur = e.currentTarget.duration;
            if (Number.isFinite(dur) && dur > 0) setTotalMs(Math.round(dur * 1000));
            if (seekRequest) {
              e.currentTarget.currentTime = Math.max(0, seekRequest.atMs / 1000);
              setCurrentMs(seekRequest.atMs);
            }
          }}
          onTimeUpdate={(e) => setCurrentMs(Math.round(e.currentTarget.currentTime * 1000))}
          className="max-h-72 w-full bg-muted/40 object-contain"
        >
          <track kind="captions" />
        </video>

        {/* Sheet-styled player bar with chapter scrubber */}
        <div className="grid gap-1.5 border-t bg-muted/40 px-3 py-2">
          <div className="relative flex items-center">
            <input
              type="range"
              aria-label="Walkthrough timeline"
              min={0}
              max={effectiveTotal}
              value={Math.min(currentMs, effectiveTotal)}
              onChange={(e) => seekTo(Number(e.target.value))}
              className="h-1.5 w-full cursor-pointer accent-primary"
            />
            {sortedChapters.map((ch) => {
              const pct = Math.max(0, Math.min(100, (ch.atMs / effectiveTotal) * 100));
              return (
                <span
                  key={`${ch.atMs}:${ch.label}`}
                  title={`${formatClock(ch.atMs)} ${ch.label}`}
                  style={{ left: `${pct}%` }}
                  className="pointer-events-none absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-background bg-info"
                />
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-2 text-2xs">
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2"
                aria-label={playing ? "Pause walkthrough" : "Play walkthrough"}
                onClick={togglePlay}
              >
                {playing ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
              </Button>
              <span className="font-mono text-muted-foreground">
                {formatClock(currentMs)} / {formatClock(effectiveTotal)}
              </span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 font-mono text-2xs"
              aria-label="Playback speed"
              onClick={cycleSpeed}
            >
              {speed}×
            </Button>
          </div>
        </div>
      </div>

      {sortedChapters.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta">
          {sortedChapters.map((ch) => {
            const isActive = activeChapter?.atMs === ch.atMs && activeChapter.label === ch.label;
            return (
              <button
                key={`${ch.atMs}:${ch.label}`}
                type="button"
                onClick={() => seekTo(ch.atMs)}
                className={cn(
                  "inline-flex items-baseline gap-1 text-left transition-colors hover:underline",
                  isActive
                    ? "font-medium text-info"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="font-mono text-2xs">{formatClock(ch.atMs)}</span>
                <span>{ch.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { type WorktreeId } from "@mend/domain";
import { Effect, Context, Layer } from "effect";

/**
 * How many sessions' last credited reads are kept. A session past it (one not read back since
 * this many others were) has its next read credited again, which finds nothing new to save.
 */
export const CREDITED_READS_KEPT = 10_000;

/**
 * The last read credited per person, project and session, by its fingerprint's digest: the
 * newest `capacity`, so a long-running server's memory does not grow with every session it saw.
 */
export class CreditedReads {
  private readonly reads = new Map<string, string>();
  readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = capacity;
  }
  /** Whether `fingerprint` is the read last credited for `key`. */
  isLast(key: string, fingerprint: string): boolean {
    return this.reads.get(key) === fingerprint;
  }
  /** Notes `fingerprint` as credited for `key`, dropping the longest-unread key past capacity. */
  note(key: string, fingerprint: string): void {
    this.reads.delete(key);
    this.reads.set(key, fingerprint);
    if (this.reads.size <= this.capacity) return;
    const oldest = this.reads.keys().next();
    if (oldest.done !== true) this.reads.delete(oldest.value);
  }
}

/** What AgentMemoryMarks offers the rest of the engine. */
export interface AgentMemoryMarksShape {
  readonly nodelessImages: Set<string>;
  readonly memoryHandovers: Set<WorktreeId>;
  readonly lastCredited: CreditedReads;
}

/**
 * Agent memory delivery's state in this process: images said to run no delivery, homes being handed
 * over, and the last read credited per person, project and session.
 */
export class AgentMemoryMarks extends Context.Service<AgentMemoryMarks, AgentMemoryMarksShape>()(
  "@mend/sessions/engine/capture/AgentMemoryMarks",
) {
  static readonly make: Effect.Effect<AgentMemoryMarksShape> = Effect.sync(() => {
    /** Images that ran no memory delivery for want of node: said once each (`deliverAgentMemory`). */
    const nodelessImages = new Set<string>();

    /** Worktrees whose home is being handed over right now: a join waits (`handOverAgentMemory`). */
    const memoryHandovers = new Set<WorktreeId>();

    /** The last read credited per person, project and session (`creditAgentMemory`). */
    const lastCredited = new CreditedReads(CREDITED_READS_KEPT);

    return AgentMemoryMarks.of({ nodelessImages, memoryHandovers, lastCredited });
  });
  static readonly layer: Layer.Layer<AgentMemoryMarks> = Layer.effect(this, this.make);
}

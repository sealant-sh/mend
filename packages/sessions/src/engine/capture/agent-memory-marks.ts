import { type WorktreeId } from "@mend/domain";
import { Effect, Context, Layer } from "effect";

/** What AgentMemoryMarks offers the rest of the engine. */
export interface AgentMemoryMarksShape {
  readonly nodelessImages: Set<string>;
  readonly memoryHandovers: Set<WorktreeId>;
  readonly lastCredited: Map<string, string>;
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
    const lastCredited = new Map<string, string>();

    return AgentMemoryMarks.of({ nodelessImages, memoryHandovers, lastCredited });
  });
  static readonly layer: Layer.Layer<AgentMemoryMarks> = Layer.effect(this, this.make);
}

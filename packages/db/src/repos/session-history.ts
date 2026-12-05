import { ForkProvenance, ForkOperation, InheritedHistory } from "@mend/domain/workbench";

/** Retained bytes are internal conversation state, never configuration or login files. */
export interface NativeSeedFile {
  readonly relativePath: string;
  readonly content: string;
}

/** A child's own retained evidence, independent of the availability of its source session. */
export interface RetainedFork {
  readonly operation: ForkOperation;
  readonly provenance: ForkProvenance;
  readonly history: InheritedHistory;
}

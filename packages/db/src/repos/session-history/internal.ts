import {
  BoundaryObservation,
  ForkProvenance,
  HistoryOperation,
  ForkOperation,
  InheritedHistory,
  NativeHistorySeed,
} from "@mend/domain/workbench";
import { Schema } from "effect";

export const decodeObservation = Schema.decodeUnknownSync(BoundaryObservation);

export const decodeOperation = Schema.decodeUnknownSync(HistoryOperation);

export const decodeSeed = Schema.decodeUnknownSync(NativeHistorySeed);

export const decodeProvenance = Schema.decodeUnknownSync(ForkProvenance);

export const decodeHistory = Schema.decodeUnknownSync(InheritedHistory);

export const encodeOperation = Schema.encodeSync(Schema.toCodecJson(ForkOperation));

export const decodeFork = Schema.decodeUnknownSync(ForkOperation);

export const encodeObservation = Schema.encodeSync(Schema.toCodecJson(BoundaryObservation));

export const encodeProvenance = Schema.encodeSync(Schema.toCodecJson(ForkProvenance));

export const encodeHistory = Schema.encodeSync(Schema.toCodecJson(InheritedHistory));

import { type PersonRecord } from "../../person-deliveries.ts";
import { type PersonExec } from "../executors.ts";

/** A person in an executor: what their in-flight apply and their `install.sh` are kept by. */
export const personKeyOf = (workspaceId: string, accountId: string) =>
  `${workspaceId}\u0000${accountId}`;

/** A person's deliveries, with what Mend last delivered into their home (`personRecordsExec`). */
export interface PersonDelivery extends PersonExec {
  readonly records: ReadonlyMap<PersonRecord, string | null>;
}

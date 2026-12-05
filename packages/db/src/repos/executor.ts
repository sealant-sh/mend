import type { ExecutorCall } from "@mend/domain/workbench";

import {
  executorCalls,
  executorServiceConnections,
  executorLinkFlows,
  executorLinks,
  organizationExecutors,
} from "../schema/workbench.ts";

export type ExecutorConfigurationRow = typeof organizationExecutors.$inferSelect;
export type ExecutorLinkRow = typeof executorLinks.$inferSelect;
export type ExecutorFlowRow = typeof executorLinkFlows.$inferSelect;
export type ExecutorServiceConnectionRow = typeof executorServiceConnections.$inferSelect;
export type ExecutorCallRow = typeof executorCalls.$inferSelect;

export const executorCallView = ({
  linkId: _link,
  sealedResult: _result,
  ...call
}: ExecutorCallRow): ExecutorCall => call;

/**
 * The answer to Mend's `session/request_permission` from what the person picked in pi.
 *
 * Esc on the prompt declines that one step and the turn goes on. `mend acp` reads ACP's
 * `cancelled` as "cancel the request", which stops the whole turn, so a dismissed approval is
 * answered with the request's reject-once option instead. A question whose options are its choices
 * has no reject option: dismissed, it is `cancelled`, and stays open in Mend to answer there.
 */
import type { PermissionAnswer } from "./acp-client.ts";
import type { PermissionOption } from "./protocol.ts";

export const answerOf = (
  options: ReadonlyArray<PermissionOption>,
  picked: string | undefined,
): PermissionAnswer => {
  const chosen =
    options.find((option) => option.name === picked) ??
    (picked === undefined ? options.find((option) => option.kind === "reject_once") : undefined);
  return chosen === undefined
    ? { outcome: { outcome: "cancelled" } }
    : { outcome: { outcome: "selected", optionId: chosen.optionId } };
};

/**
 * Where focus goes once the control that opened a dialog is gone: after a discard, its workspace
 * leaves the list, and its button with it, for good. The next item's button takes the gone one's
 * place (`openers[index]`, as the list is now); with none, the first of `fallbacks` that is still
 * on the page: the section's heading, else the tab's first sentence, which outlives every section.
 * `null` when none is there.
 */
export const focusAfterGone = (openers: ReadonlyArray<HTMLElement>, index: number, fallbacks: ReadonlyArray<HTMLElement | null>): HTMLElement | null => {
  const next = openers[index];
  if (next !== undefined && next.isConnected) return next;
  return fallbacks.find((f): f is HTMLElement => f !== null && f.isConnected) ?? null;
};

/**
 * Whether focus was lost: on nothing, the page's body, or an element no longer on the page. Focus
 * a person put somewhere else is never taken from them.
 */
export const focusLost = (active: Element | null, body: Element | null): boolean => active === null || active === body || !active.isConnected;

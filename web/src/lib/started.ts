/**
 * The sessions this tab started, with what the person chose for each: the session's page shows
 * them at once, before the session list has the session (its feed brings it a moment later).
 * Held for the tab's life only, and never more than a few.
 */

export type Started = { readonly title: string; readonly project: string; readonly agent: string };

const MOST = 20;
const started = new Map<string, Started>();

export const rememberStarted = (id: string, s: Started): void => {
  started.delete(id);
  started.set(id, s);
  while (started.size > MOST) {
    const oldest = started.keys().next();
    if (oldest.done === true) break;
    started.delete(oldest.value);
  }
};

export const startedOf = (id: string): Started | undefined => started.get(id);

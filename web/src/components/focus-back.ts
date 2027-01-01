import { useEffect, useRef } from "react";

/**
 * Focus for a control that is drawn again when what took its place goes: a button a form
 * replaced while it was open. `back()` before hiding the form; the control's `ref` takes focus
 * once React has drawn it, from an effect, never a frame later, when on a slow machine it may not
 * be there yet and the focus would be lost for good. A control that stays drawn under a dialog
 * needs none of this.
 */
export function useFocusBack<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const due = useRef(false);
  useEffect(() => {
    if (!due.current || ref.current === null) return;
    ref.current.focus();
    due.current = false;
  });
  return {
    ref,
    back: () => {
      due.current = true;
    },
  };
}

/** Where focus may rest when the control it was on is gone: a machine, a section of a page, the page. */
const PLACES = "li[aria-labelledby], section[aria-label], section[aria-labelledby], [role=region], main";

/**
 * Focus after a change made from a control the change may take away: a Remove… that removes its
 * row, a Revoke… that leaves the row without it, a Drain swapped for an Undrain. A dialog's own
 * return to the button it opened from would land on nothing, and the person on a keyboard or a
 * screen reader at the top of the page.
 *
 * `arm()` when the dialog opens, or before a one-press change: it notes the places around the
 * control, nearest first. Once the change is made, read the page again (await its refetch), then
 * `made()` and close the dialog: focus goes to the control if it is still drawn, else to the
 * nearest place still drawn (named, for a screen reader to say), set once the dialog has let go,
 * its own `finalFocus` told to move nothing. After a cancel or a refusal the dialog returns focus
 * as usual. A one-press change calls `place()` itself.
 */
export function useFocusAfterChange<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const around = useRef<ReadonlyArray<HTMLElement>>([]);
  const changed = useRef(false);
  const nearest = (): HTMLElement | null => {
    const p = around.current.find((e) => e.isConnected) ?? null;
    // A place takes focus without joining the order Tab goes through.
    if (p !== null && !p.hasAttribute("tabindex")) p.tabIndex = -1;
    return p;
  };
  const where = (): HTMLElement | null => (ref.current?.isConnected === true ? ref.current : nearest());
  return {
    ref,
    arm: () => {
      changed.current = false;
      const chain: HTMLElement[] = [];
      let at = ref.current?.parentElement?.closest<HTMLElement>(PLACES) ?? null;
      while (at !== null) {
        chain.push(at);
        at = at.parentElement?.closest<HTMLElement>(PLACES) ?? null;
      }
      around.current = chain;
    },
    made: () => {
      changed.current = true;
      // After the dialog's close is drawn: what is there now is what the change left.
      setTimeout(() => where()?.focus(), 0);
    },
    /** For a dialog's `finalFocus`: after a change it moves nothing (`made` places focus); else its usual return. */
    finalFocus: (): boolean => !changed.current,
    /** After a one-press change, read again: focus goes where `made` would send it, once the change is drawn. */
    place: () => {
      setTimeout(() => where()?.focus(), 0);
    },
    /** After a change that will take the control away once read again, though it is drawn now: the nearest place. */
    leave: () => {
      nearest()?.focus();
    },
    /** A dialog opened by no button of its own (a select's change) was cancelled: focus goes back to the control. */
    cancelled: () => {
      setTimeout(() => ref.current?.focus(), 0);
    },
  };
}

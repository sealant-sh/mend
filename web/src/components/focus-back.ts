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

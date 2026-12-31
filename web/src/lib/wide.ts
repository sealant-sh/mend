import { useSyncExternalStore } from "react";

/**
 * Whether the window is a desk's (1024px and wider, Tailwind's `lg`): the sidebar there, the tab bar
 * under it. What only one of them has is rendered only there, so the page holds one inbox and one
 * title to move focus to, not a second one hidden by a class.
 */
const QUERY = "(min-width: 1024px)";

const subscribe = (changed: () => void): (() => void) => {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
};

export const useWide = (): boolean => useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => true);

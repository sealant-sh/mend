import { useState } from "react";

/**
 * The secret a handed link carries after `#` (`/join#<token>`, `/reset#<token>`): a browser never
 * sends the fragment to any server, nor in a `Referer`. It is read once, kept only in the page's
 * memory, and taken out of the address bar and the history at once, so a screenshot, a shared
 * screen or the back button shows none of it.
 */
export const takeFragmentSecret = (location: Location, history: History): string | null => {
  const raw = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (raw !== "") history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  // A token is 64 hex digits (`api.is_hex32`); anything else is no link of Mend's.
  return /^[0-9a-f]{64}$/.test(raw) ? raw : raw === "" ? null : "";
};

/** `takeFragmentSecret` for a page: read once, on the first render. "" for a malformed one. */
export const useFragmentSecret = (): string | null => {
  const [secret] = useState(() => takeFragmentSecret(window.location, window.history));
  return secret;
};

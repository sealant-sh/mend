import { useLayoutEffect, useState } from "react";

/**
 * The secret a handed link carries after `#` (`/join#<token>`, `/reset#<token>`): a browser never
 * sends the fragment to any server, nor in a `Referer`. It is read once, kept only in the page's
 * memory, and taken out of the address bar and the history at once, so a screenshot, a shared
 * screen or the back button shows none of it.
 */
const parseFragmentSecret = (location: Location): string | null => {
  const raw = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  // A token is 64 hex digits (`api.is_hex32`); anything else is no link of Mend's.
  return /^[0-9a-f]{64}$/.test(raw) ? raw : raw === "" ? null : "";
};

export const takeFragmentSecret = (location: Location, history: History): string | null => {
  const secret = parseFragmentSecret(location);
  if (location.hash.length > 1) history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  return secret;
};

/**
 * The secret taken at startup before the router mounts or a lazy page loads, so it leaves the
 * address bar immediately and survives a Suspense retry without mutating history during render.
 */
let captured: { readonly path: string; readonly secret: string | null } | null = null;

/** Takes the fragment secret on `/join` or `/reset` before the router initializes. */
export const captureFragmentSecret = (location: Location, history: History): void => {
  if (location.pathname !== "/join" && location.pathname !== "/reset") return;
  if (location.hash.length <= 1) return;
  captured = { path: location.pathname, secret: takeFragmentSecret(location, history) };
};

/** `takeFragmentSecret` for a page: read once without side effects during render. "" for a malformed one. */
export const useFragmentSecret = (): string | null => {
  const [secret] = useState(() => {
    if (captured !== null && captured.path === window.location.pathname) return captured.secret;
    return parseFragmentSecret(window.location);
  });
  useLayoutEffect(() => {
    if (captured !== null && captured.path === window.location.pathname) captured = null;
    if (window.location.hash.length > 1) {
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
    }
  }, []);
  return secret;
};

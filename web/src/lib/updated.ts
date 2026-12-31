/**
 * A page from one build of the console asks for a file of its own after the server moved to
 * another build: the file is gone (404), and its import fails. That is no fault to show as a blank
 * page or an error: Mend was updated, and the page says so (`UpdatedScreen`).
 */

/** The build this page came from (`vite.config.ts` names it). */
export const THIS_BUILD: string = typeof import.meta.env["MEND_BUILD"] === "string" ? (import.meta.env["MEND_BUILD"] as string) : "dev";

/** Whether `error` is a module or one of its files that failed to load. */
export const isLoadFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const m = error.message;
  return (
    m.includes("dynamically imported module") ||
    m.includes("Importing a module script failed") ||
    m.includes("Unable to preload CSS") ||
    m.includes("module script") ||
    error.name === "ChunkLoadError"
  );
};

/** The build a page names (`<meta name="mend-build">`), read from its text without running it. */
export const buildOfPage = (html: string): string | null => html.match(/<meta name="mend-build" content="([^"%]+)"/)?.[1] ?? null;

export type ServedBuild =
  | { readonly kind: "same" }
  | { readonly kind: "other"; readonly build: string }
  | { readonly kind: "unreachable" }
  /** The server answered, with no console of a build: it may be starting, or without one. */
  | { readonly kind: "none" };

/** Which build the server serves now, against this page's. */
export const servedBuild = async (): Promise<ServedBuild> => {
  let text: string;
  try {
    const response = await fetch("/", { cache: "no-store", credentials: "same-origin" });
    text = await response.text();
  } catch {
    return { kind: "unreachable" };
  }
  const build = buildOfPage(text);
  if (build === null) return { kind: "none" };
  return build === THIS_BUILD ? { kind: "same" } : { kind: "other", build };
};

type Listener = () => void;
let updated = false;
const listeners = new Set<Listener>();

/** Says, once, that Mend was updated under this page. */
export const markUpdated = (): void => {
  if (updated) return;
  updated = true;
  for (const l of listeners) l();
};

export const isUpdated = (): boolean => updated;

export const onUpdated = (l: Listener): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/**
 * Vite says when a file a lazy part of the page needs did not load. The page asks the server which
 * build it serves: another one means Mend was updated.
 */
export const watchForUpdates = (target: Window): void => {
  target.addEventListener("vite:preloadError", (event) => {
    event.preventDefault();
    void servedBuild().then((b) => {
      if (b.kind === "other") markUpdated();
    });
  });
};

import { InlineAlert } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@mend/ui/components/ui/empty";
import { Separator } from "@mend/ui/components/ui/separator";
import { Skeleton } from "@mend/ui/components/ui/skeleton";
import { cn } from "@mend/ui/lib/utils";
import { type ErrorComponentProps, Link, useRouter } from "@tanstack/react-router";
import { RefreshCw, SearchX } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

import type { Failure } from "#/api/client.ts";
import { isLoadFailure, markUpdated, servedBuild, type ServedBuild } from "#/lib/updated.ts";
import { failureWords } from "#/lib/words.ts";

/**
 * The router's default screens (pending, error, not found) and the screen for a page whose build
 * the server no longer serves. Each says what happened and gives a way out, in the console's own
 * words: an exception's text is never shown. A whole page sits as Sheet's pages do: the desk, the
 * sheet inset on it, and one centred 560px column.
 */

/** On a phone, a page's actions are 44px touch targets (DESIGN.md). */
const TOUCH = "max-md:h-11 max-md:px-4 max-md:text-lead";

/** Inside the signed-in frame the desk and the sheet are drawn already: a screen is its column. */
const InSheetContext = createContext(false);

export function InSheet({ children }: { readonly children: ReactNode }) {
  return <InSheetContext.Provider value>{children}</InSheetContext.Provider>;
}

const COLUMN = "mx-auto w-full max-w-140 px-5 pt-10 pb-10 md:pt-16";

function SheetPage({ children }: { readonly children: ReactNode }) {
  if (useContext(InSheetContext)) return <div className={COLUMN}>{children}</div>;
  return (
    <div className="flex min-h-dvh flex-col bg-canvas p-sheet-inset md:flex-row">
      <div className="px-3 pt-2 pb-3 text-lead font-semibold text-foreground md:w-sidebar md:shrink-0 md:px-3 md:pt-3">Mend</div>
      <main className="flex-1 rounded-xl border border-sheet-border bg-background shadow-sheet">
        <div className={COLUMN}>{children}</div>
      </main>
    </div>
  );
}

function GoHome({ variant }: { readonly variant: "default" | "outline" }) {
  return (
    <Link to="/" className={cn(buttonVariants({ variant }), TOUCH)}>
      Go home
    </Link>
  );
}

export function PendingScreen() {
  return (
    <SheetPage>
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">Loading</span>
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </SheetPage>
  );
}

/** Reload the whole page: the way out of a page whose build is gone. */
const reload = () => window.location.reload();

export function UpdatedScreen() {
  // It replaces whatever page was open, with no move between pages: focus goes to its title, so a
  // screen reader says what happened.
  useEffect(() => {
    document.querySelector<HTMLElement>("[data-page-title]")?.focus({ preventScroll: true });
  }, []);
  return (
    <SheetPage>
      <h1 tabIndex={-1} data-page-title className="text-2xl font-semibold tracking-tight text-foreground outline-none">
        Mend was updated
      </h1>
      <p className="mt-4 text-prose text-pretty text-foreground">
        This page is from the version of the console before the update, and the part you opened is not in the new one. Reload to open the new
        version.
      </p>
      <p className="mt-3 text-row text-pretty text-muted-foreground">Sessions go on as before. Text you typed on this page and did not send is lost on reload.</p>
      <Separator className="my-8" />
      <div className="flex justify-end">
        <Button type="button" className={TOUCH} onClick={reload}>
          <RefreshCw aria-hidden />
          Reload
        </Button>
      </div>
    </SheetPage>
  );
}

/**
 * A page that failed to render or load. A file of the page that is gone means Mend was updated;
 * anything else says only that the page didn't load and how to go on.
 */
export function RouteErrorScreen({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const loadFailure = isLoadFailure(error);
  const [served, setServed] = useState<ServedBuild | null>(null);
  useEffect(() => {
    if (!loadFailure) return;
    let live = true;
    void servedBuild().then((b) => {
      if (!live) return;
      setServed(b);
      if (b.kind === "other") markUpdated();
    });
    return () => {
      live = false;
    };
  }, [loadFailure]);
  if (loadFailure && served === null) return <PendingScreen />;
  if (served?.kind === "other") return <UpdatedScreen />;
  const retry = () => {
    reset();
    void router.invalidate();
  };
  const unreachable = served?.kind === "unreachable";
  return (
    <SheetPage>
      <h1 tabIndex={-1} data-page-title className="text-2xl font-semibold tracking-tight text-foreground outline-none">
        This page didn't load
      </h1>
      <InlineAlert className="mt-6" title={unreachable ? "Mend's server didn't answer." : "Something in the console went wrong."}>
        {unreachable
          ? "Check your connection, or wait a minute, and try again."
          : "Try again, or reload the page. If it happens again, the browser's console says more, and the server's log may say why."}
      </InlineAlert>
      <Separator className="my-8" />
      <div className="flex flex-wrap justify-end gap-2">
        <GoHome variant="outline" />
        <Button type="button" className={TOUCH} onClick={retry}>
          Try again
        </Button>
      </div>
    </SheetPage>
  );
}

export function NotFoundScreen() {
  return (
    <SheetPage>
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SearchX aria-hidden />
          </EmptyMedia>
          <EmptyTitle>
            <h1 tabIndex={-1} data-page-title className="outline-none">
              Page not found
            </h1>
          </EmptyTitle>
          <EmptyDescription>Nothing is at this address. Check the link, or start again from home.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <GoHome variant="default" />
        </EmptyContent>
      </Empty>
    </SheetPage>
  );
}

/** A read in progress, inside a page: one quiet line, as a status. */
export function QueryPending({ what }: { readonly what: string }) {
  return (
    <p role="status" className="px-4 py-3 text-row text-muted-foreground lg:px-0">
      Loading {what}
    </p>
  );
}

/**
 * A read again that failed, with what an earlier one gave still shown: the page keeps it, and
 * everything the person is doing on it (a form half filled, a link shown once), and says that
 * what shows is from the last read. A read that never gave anything is `QueryError`'s.
 */
export function QueryStale({ failure, what, retry, retrying }: { readonly failure: Failure; readonly what: string; readonly retry: () => void; readonly retrying: boolean }) {
  const words = failureWords(failure, `Reading ${what}`);
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-meta text-warning max-lg:px-4">
      <span>
        {`${what.charAt(0).toUpperCase()}${what.slice(1)} couldn't be read again just now: what shows is from the last read. ${words.title}`}
      </span>
      <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={retry} disabled={retrying}>
        {retrying ? "Trying again…" : "Try again"}
      </Button>
    </div>
  );
}

/** A read that failed, inside a page: what happened, in the console's words, and Try again. */
export function QueryError({ failure, what, retry, retrying }: { readonly failure: Failure; readonly what: string; readonly retry: () => void; readonly retrying: boolean }) {
  const words = failureWords(failure, `Reading ${what}`);
  return (
    <InlineAlert
      title={`${what.charAt(0).toUpperCase()}${what.slice(1)} didn't load. ${words.title}`}
      className="my-3 max-lg:mx-4"
      actions={
        <Button type="button" variant="outline" size="sm" className="max-lg:h-11" onClick={retry} disabled={retrying}>
          {retrying ? "Trying again…" : "Try again"}
        </Button>
      }
    >
      {words.detail}
    </InlineAlert>
  );
}

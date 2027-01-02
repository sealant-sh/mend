import { QueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createRootRouteWithContext, createRoute, createRouter, Outlet, redirect, useRouterState } from "@tanstack/react-router";
import { type ComponentType, lazy, Suspense, useEffect, useSyncExternalStore } from "react";

import { AppFrame } from "#/components/app-frame.tsx";
import { NotFoundScreen, PendingScreen, RouteErrorScreen, UpdatedScreen } from "#/components/route-screens.tsx";
import { SettingsList } from "#/components/settings/settings-nav.tsx";
import { HomePage } from "#/pages/home.tsx";
import { type Reason, SignInPage } from "#/pages/sign-in.tsx";
import { readerOf } from "#/lib/inbox.ts";
import { isSignedOut, meQuery } from "#/lib/session.ts";
import { isUpdated, onUpdated } from "#/lib/updated.ts";

/**
 * The console's pages. Every path here is one of `api.console_pages()` (pkg/api), which the server
 * answers with this page; anything else is the API's.
 */

interface Context {
  readonly queryClient: QueryClient;
}

/** After each move between pages, focus goes to the new page's title, which screen readers read. */
function FocusOnNavigate() {
  const location = useRouterState({ select: (s) => s.location.href });
  const loading = useRouterState({ select: (s) => s.status === "pending" });
  useEffect(() => {
    if (loading) return;
    const title = document.querySelector<HTMLElement>("[data-page-title]");
    if (title !== null && !title.contains(document.activeElement)) title.focus({ preventScroll: true });
  }, [location, loading]);
  return null;
}

function Root() {
  const updated = useSyncExternalStore(onUpdated, isUpdated);
  if (updated) return <UpdatedScreen />;
  return (
    <>
      <FocusOnNavigate />
      <Outlet />
    </>
  );
}

const rootRoute = createRootRouteWithContext<Context>()({
  component: Root,
  notFoundComponent: NotFoundScreen,
  errorComponent: RouteErrorScreen,
  pendingComponent: PendingScreen,
});

const reasonOf = (v: unknown): Reason | undefined => (v === "reset" || v === "ended" || v === "deleted_account" || v === "deleted_org" ? v : undefined);

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: (search: Record<string, unknown>): { readonly reason?: Reason; readonly next?: string } => {
    const reason = reasonOf(search["reason"]);
    const next = search["next"];
    return { ...(reason === undefined ? {} : { reason }), ...(typeof next === "string" ? { next } : {}) };
  },
  component: function SignIn() {
    const { reason, next } = signInRoute.useSearch();
    return <SignInPage reason={reason} next={next} />;
  },
});

/**
 * A page loaded only when it is opened. A file that fails to load reaches the route's error screen,
 * which asks the server which build it serves: another one means Mend was updated
 * (`RouteErrorScreen`). The router's own lazy loader reloads the page instead, losing what was
 * typed in it, so it is not used.
 */
const lazyPage = (load: () => Promise<ComponentType>) => {
  const Page = lazy(async () => ({ default: await load() }));
  return function LazyPage() {
    return (
      <Suspense fallback={<PendingScreen />}>
        <Page />
      </Suspense>
    );
  };
};

const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/join",
  component: lazyPage(async () => (await import("#/pages/join.tsx")).JoinPage),
});

const resetRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reset",
  component: lazyPage(async () => (await import("#/pages/reset.tsx")).ResetPage),
});

/** Every signed-in page: nobody signed in goes to sign in, and comes back after. */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context, location }) => {
    try {
      await context.queryClient.ensureQueryData(meQuery());
    } catch (error) {
      if (isSignedOut(error)) throw redirect({ to: "/sign-in", search: location.href === "/" ? {} : { next: location.href } });
      throw error;
    }
  },
  component: function App() {
    const me = useSuspenseQuery(meQuery()).data;
    return <AppFrame me={me} />;
  },
});

const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: function Home() {
    const me = useSuspenseQuery(meQuery()).data;
    return <HomePage person={me.person} />;
  },
});

/** `/new`: the New session composer, which a phone has here, as its home is the inbox. */
const newRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/new",
  component: function NewSession() {
    const me = useSuspenseQuery(meQuery()).data;
    return <HomePage person={me.person} />;
  },
});

const settingsRoute = createRoute({ getParentRoute: () => appRoute, path: "/settings" });

/** `/settings`: on a phone, the list of settings; on a desktop, Account, the first of them. */
const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  component: function SettingsIndex() {
    const Account = accountPage;
    return (
      <>
        <SettingsList />
        <div className="flex min-h-0 flex-1 flex-col max-lg:hidden">
          <Account />
        </div>
      </>
    );
  },
});

const sessionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/s/$id",
  component: function Session() {
    const { id } = sessionRoute.useParams();
    const me = useSuspenseQuery(meQuery()).data;
    return (
      <Suspense fallback={<PendingScreen />}>
        <SessionPage id={id} me={readerOf(me)} />
      </Suspense>
    );
  },
});

/** The session page, loaded when a session is opened: the conversation and its kit stay out of the first load. */
const SessionPage = lazy(async () => ({ default: (await import("#/pages/session.tsx")).SessionPage }));

const projectsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/p",
  component: lazyPage(async () => (await import("#/pages/projects.tsx")).ProjectsPage),
});

/** The machines page, loaded when it is opened. */
const MachinesPage = lazy(async () => ({ default: (await import("#/pages/machines.tsx")).MachinesPage }));

const machinesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/m",
  component: function Machines() {
    const me = useSuspenseQuery(meQuery()).data;
    return (
      <Suspense fallback={<PendingScreen />}>
        <MachinesPage me={me} />
      </Suspense>
    );
  },
});

/** One project's page, loaded when a project is opened. */
const ProjectPage = lazy(async () => ({ default: (await import("#/pages/project.tsx")).ProjectPage }));

const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/p/$id",
  component: function Project() {
    const { id } = projectRoute.useParams();
    const me = useSuspenseQuery(meQuery()).data;
    return (
      <Suspense fallback={<PendingScreen />}>
        <ProjectPage id={id} me={me} />
      </Suspense>
    );
  },
});

const accountPage = lazyPage(async () => (await import("#/pages/settings-account.tsx")).AccountSettings);

const accountRoute = createRoute({ getParentRoute: () => settingsRoute, path: "/account", component: accountPage });

const loginsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/logins",
  component: lazyPage(async () => (await import("#/pages/settings-logins.tsx")).LoginsSettings),
});

const organizationRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/organization",
  component: lazyPage(async () => (await import("#/pages/settings-organization.tsx")).OrganizationSettings),
});

const peopleRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/people",
  component: lazyPage(async () => (await import("#/pages/settings-people.tsx")).PeopleSettings),
});

const keysRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/keys",
  component: lazyPage(async () => (await import("#/pages/settings-keys.tsx")).KeysSettings),
});

const activityRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/activity",
  component: lazyPage(async () => (await import("#/pages/settings-activity.tsx")).ActivitySettings),
});

const serverRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/server",
  component: lazyPage(async () => (await import("#/pages/settings-server.tsx")).ServerSettings),
});

const routeTree = rootRoute.addChildren([signInRoute, joinRoute, resetRoute, appRoute.addChildren([homeRoute, newRoute, sessionRoute, projectsRoute, projectRoute, machinesRoute, settingsRoute.addChildren([settingsIndexRoute, accountRoute, loginsRoute, keysRoute, organizationRoute, peopleRoute, activityRoute, serverRoute])])]);

export const makeRouter = (queryClient: QueryClient) =>
  createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: false,
    defaultPendingMs: 300,
    defaultNotFoundComponent: NotFoundScreen,
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}

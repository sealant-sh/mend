// @vitest-environment jsdom
import { OrganizationId, ProjectId } from "@mend/domain";
import { RemovedProject } from "@mend/domain/workbench";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { deserialize, serialize, type SuperJSONResult } from "superjson";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TRPCProvider, trpcLinks } from "#/lib/trpc";
import { bodyText, urlText } from "#/test-fixtures/fake-fetch";

import type { AppRouter } from "../../server/routers/index.ts";
import { RemovedProjects } from "./removed-projects.tsx";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SPOON = new RemovedProject({
  id: ProjectId.make("project-spoon"),
  name: "spoon",
  organizationId: OrganizationId.make("org-1"),
  visibility: "shared",
  createdByUserId: "user-1",
  removedAt: new Date("2026-12-01T10:00:00Z"),
  removedByUserId: "user-1",
  state: "removed",
  rights: { restore: true, purge: true },
});

type Answer = { readonly data: unknown } | { readonly refusal: string; readonly tag: string };

/**
 * The web tier's /trpc, faked at fetch: the removed list is whatever `removed` holds, and each
 * restore is answered by the next entry of `restores`, which the test settles when it chooses.
 */
const makeServer = () => {
  const server: {
    removed: ReadonlyArray<RemovedProject>;
    readonly restores: Array<Promise<Answer>>;
    readonly asked: Array<unknown>;
  } = { removed: [SPOON], restores: [], asked: [] };
  const answer = (path: string, input: unknown): Promise<Answer> => {
    // As the web tier sends them: plain fields, which superjson walks to keep the Dates.
    if (path === "projects.removed")
      return Promise.resolve({ data: server.removed.map((project) => ({ ...project })) });
    if (path === "projects.list") return Promise.resolve({ data: [] });
    if (path === "projects.restore") {
      server.asked.push(input);
      const next = server.restores.shift();
      if (next === undefined) throw new Error("no restore answer set");
      return next;
    }
    throw new Error(`no fake answer for ${path}`);
  };
  const fetch = async (url: URL | RequestInfo, init?: { readonly body?: unknown }) => {
    const paths = new URL(urlText(url)).pathname.replace("/trpc/", "").split(",");
    // The client sends queries as POST too (`methodOverride` in trpcLinks): inputs by position.
    const inputs: Record<string, SuperJSONResult> = JSON.parse(bodyText(init));
    const answers = await Promise.all(
      paths.map((path, index) => {
        const sent = inputs[String(index)];
        return answer(path, sent === undefined ? undefined : deserialize(sent));
      }),
    );
    const refused = answers.some((each) => "refusal" in each);
    return new Response(
      JSON.stringify(
        answers.map((each) =>
          "refusal" in each
            ? {
                error: serialize({
                  message: each.refusal,
                  code: -32600,
                  data: { code: "CONFLICT", httpStatus: 409, tag: each.tag },
                }),
              }
            : { result: { data: serialize(each.data) } },
        ),
      ),
      { status: refused ? 409 : 200, headers: { "content-type": "application/json" } },
    );
  };
  return { server, fetch };
};

/** A restore answer the test settles later: the server has restored, its answer is on its way. */
const held = () => {
  let resolve: ((answer: Answer) => void) | undefined;
  const promise = new Promise<Answer>((done) => {
    resolve = done;
  });
  return { promise, settle: (answer: Answer) => resolve?.(answer) };
};

let root: Root | null = null;
beforeEach(() => {
  // The phone hook reads the screen's width; jsdom has no media queries.
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const render = async (fetch: ReturnType<typeof makeServer>["fetch"]) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = createTRPCClient<AppRouter>({ links: trpcLinks("http://web.test/trpc", fetch) });
  const restored: Array<string> = [];
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={client} queryClient={queryClient}>
          <RemovedProjects
            organizationName="Northwind"
            members={[]}
            onRestored={(name) => restored.push(name)}
          />
        </TRPCProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return { queryClient, restored };
};

const settle = () => act(async () => new Promise((done) => setTimeout(done, 0)));

const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find((b) => b.textContent === name);
  if (found === undefined) throw new Error(`no button named ${name}`);
  return found;
};

const click = async (name: string) => {
  await act(async () => button(name).click());
  await settle();
};

/** Types into a controlled input the way a browser does: React reads the native value. */
const type = async (label: string, value: string) => {
  const labelled = [...document.querySelectorAll("label")].find((l) => l.textContent === label);
  const input = labelled === undefined ? null : document.getElementById(labelled.htmlFor);
  if (!(input instanceof HTMLInputElement)) throw new Error(`no field labelled ${label}`);
  await act(async () => {
    Reflect.set(HTMLInputElement.prototype, "value", value, input);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

/** Unfolds Removed projects: its trigger reads the name and then the count. */
const unfold = async () => {
  const trigger = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Removed projects"),
  );
  if (trigger === undefined) throw new Error(`no Removed projects in ${document.body.innerHTML}`);
  await act(async () => trigger.click());
  await settle();
};

const rowShown = () =>
  [...document.querySelectorAll('ul[aria-label="Removed projects"] li')].some((row) =>
    row.textContent?.includes(SPOON.name),
  );

/**
 * The removed list is read again before the restore's answer is handled, as happens when the
 * restore's own two reads (the projects and the removed list) come back in separate responses:
 * the row leaves the page while its restore is still settling.
 */
const rowLeavesBeforeTheAnswer = async (
  page: Awaited<ReturnType<typeof render>>,
  server: ReturnType<typeof makeServer>["server"],
) => {
  server.removed = [];
  await act(() => page.queryClient.refetchQueries());
  await settle();
  expect(rowShown()).toBe(false);
};

describe("Removed projects", () => {
  it("confirms a restore even when its row has left the list before the answer arrives", async () => {
    const { server, fetch } = makeServer();
    const page = await render(fetch);
    await unfold();
    const answer = held();
    server.restores.push(answer.promise);

    await click("Restore");
    expect(server.asked).toEqual([{ id: SPOON.id }]);
    await rowLeavesBeforeTheAnswer(page, server);
    answer.settle({ data: { id: SPOON.id, name: "spoon" } });
    await settle();

    expect(page.restored).toEqual(["spoon"]);
  });

  it("confirms a restore under a new name, once the old one was taken", async () => {
    const { server, fetch } = makeServer();
    const page = await render(fetch);
    await unfold();
    server.restores.push(
      Promise.resolve({ refusal: "That name is taken.", tag: "ProjectNameConflict" }),
    );
    await click("Restore");
    await type("Restore as", "spoon-back");
    const answer = held();
    server.restores.push(answer.promise);

    await click("Restore");
    expect(server.asked).toEqual([{ id: SPOON.id }, { id: SPOON.id, name: "spoon-back" }]);
    await rowLeavesBeforeTheAnswer(page, server);
    answer.settle({ data: { id: SPOON.id, name: "spoon-back" } });
    await settle();

    expect(page.restored).toEqual(["spoon-back"]);
  });
});

// @vitest-environment jsdom
import { PreviewId, PreviewLabel, ProjectId, WorktreeId } from "@mend/domain";
import { type PreviewStatus, previewStatusLine } from "@mend/domain/workbench";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { serialize } from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppRouter } from "../server/routers/index.ts";
import type { WorktreePreviewDto, WorktreePreviewsDto } from "./api.ts";
import { joinPath, previewShowing, useWorktreePreviews, whyNoOpen } from "./previews.ts";
import { TRPCProvider, trpcLinks } from "./trpc.ts";

const WORKTREE = WorktreeId.make("worktree-1");

const shown = (
  name: string,
  facts: ReadonlyArray<PreviewStatus>,
  now = new Date(),
): WorktreePreviewDto => ({
  preview: {
    id: PreviewId.make(`pv-${name}`),
    projectId: ProjectId.make("project-1"),
    worktreeId: WORKTREE,
    serviceName: name,
    label: PreviewLabel.make("aaaaaaaaaaaaaaaaaaaaaaaaaa"),
    state: "kept",
    scope: "worktree",
  },
  binding: { _tag: "Unbound", reason: "no-live-attempt" },
  status: facts.map((status) => previewStatusLine(status, { now })),
  facts,
  open: null,
  boundTo: null,
  serverPreview: null,
});

const said = (
  starting: boolean,
  ...previews: ReadonlyArray<WorktreePreviewDto>
): WorktreePreviewsDto => ({
  previews,
  unprepared: null,
  starting,
  routing: null,
  frameSite: null,
  serverPreviews: [],
});

const setupFact: PreviewStatus = { _tag: "Starting", service: "web", phase: "setup" };
const setup = () => said(true, shown("web", [setupFact]));

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  vi.useRealTimers();
});

function Probe({ id }: { readonly id: WorktreeId }) {
  const read = useWorktreePreviews(id).data;
  return <p>{read?.previews[0]?.status[0]}</p>;
}

const mount = (answer: (id: string) => WorktreePreviewsDto, worktreeId = WORKTREE) => {
  const asked: Array<string> = [];
  // The client sends queries as POST (`methodOverride` in trpcLinks), so the input is in the body.
  const fetch = (_url: URL | RequestInfo, init?: { readonly body?: unknown }) => {
    const id = /"id":"([^"]+)"/.exec(typeof init?.body === "string" ? init.body : "")?.[1] ?? "";
    asked.push(id);
    return Promise.resolve(
      new Response(JSON.stringify([{ result: { data: serialize(answer(id)) } }]), {
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const client = createTRPCClient<AppRouter>({ links: trpcLinks("http://web.test/trpc", fetch) });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  const mounted = createRoot(host);
  root = mounted;
  const show = (id: WorktreeId) =>
    act(() =>
      mounted.render(
        <QueryClientProvider client={queryClient}>
          <TRPCProvider trpcClient={client} queryClient={queryClient}>
            <Probe id={id} />
          </TRPCProvider>
        </QueryClientProvider>,
      ),
    );
  show(worktreeId);
  return { asked, show, text: () => host?.textContent };
};

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("the Services card's previews read", () => {
  it("is not read again on a timer while a preview starts: the workbench events read it", async () => {
    vi.useFakeTimers();
    const page = mount(() => setup());
    await wait(10);
    expect(page.asked).toEqual([WORKTREE]);
    expect(page.text()).toBe("preview · web · starting · setup");
    await wait(10 * 60_000);
    expect(page.asked).toEqual([WORKTREE]);
  });
});

describe("why a running Service's row offers no Open", () => {
  const row = {
    live: true,
    open: null,
    reach: "direct" as const,
    browserUrl: "http://10.0.0.40:43127/",
    observed: "reachable",
  };

  it("says a reachable port that is not declared a web page has no browser link, and how to declare it", () => {
    expect(whyNoOpen({ ...row, browserUrl: null })).toContain('browserScheme = "http"');
  });

  it("says Mend has not reached the port yet, or what it last observed", () => {
    expect(whyNoOpen({ ...row, observed: null })).toContain("has not reached its port yet");
    expect(whyNoOpen({ ...row, observed: "unreachable" })).toContain(
      "last observed it unreachable",
    );
  });

  it("says a UDP-only Service opens in no browser", () => {
    expect(whyNoOpen({ ...row, reach: "none" })).toContain("UDP only");
  });

  it("says nothing where Open shows, the Service stopped, or the tunnel command explains it", () => {
    expect(whyNoOpen({ ...row, open: { _tag: "Link", href: "http://x/" } })).toBeNull();
    expect(whyNoOpen({ ...row, live: false })).toBeNull();
    expect(whyNoOpen({ ...row, reach: "tunnel" })).toBeNull();
  });
});

describe("the Preview view's address", () => {
  it("opens a typed path through Mend's relative preview link", () => {
    expect(joinPath("/preview-auth?preview=pv-web&path=%2F", "docs/start")).toBe(
      "/preview-auth?preview=pv-web&path=%2Fdocs%2Fstart",
    );
    expect(joinPath("/preview-auth?preview=pv-web&path=%2F", "")).toBe(
      "/preview-auth?preview=pv-web&path=%2F",
    );
  });

  it("opens a typed path on a preview's own origin", () => {
    expect(joinPath("https://pv-web.preview.example.test/old?x=1", "/docs")).toBe(
      "https://pv-web.preview.example.test/docs",
    );
  });
});

const LINK = "/preview-auth?preview=pv-web&path=%2F";
const BOX = { protocol: "https:", hostname: "alpha.mend.run" } as const;

describe("whether the Preview view shows the app in a frame", () => {
  it("frames a preview Mend serves on the site it shares with this page", () => {
    expect(previewShowing(LINK, "mend.run", BOX)).toEqual({ _tag: "Frame" });
    // Rendered on the server, the page is at APP_URL, which the server decided for.
    expect(previewShowing(LINK, "mend.run", null)).toEqual({ _tag: "Frame" });
  });

  it("offers the link where a frame could not stay signed in", () => {
    for (const [frameSite, page] of [
      [null, BOX],
      [null, null],
      ["mend.run", { protocol: "https:", hostname: "mend-box.tail1.ts.net" }],
      ["mend.run", { protocol: "http:", hostname: "alpha.mend.run" }],
      ["mend.run", { protocol: "https:", hostname: "xmend.run" }],
    ] as const) {
      expect(previewShowing(LINK, frameSite, page)).toEqual({ _tag: "Link", why: "another-site" });
    }
    expect(previewShowing("http://localhost:5173", "mend.run", BOX)).toEqual({
      _tag: "Link",
      why: "own-address",
    });
  });
});

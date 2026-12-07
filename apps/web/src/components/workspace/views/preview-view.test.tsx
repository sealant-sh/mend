// @vitest-environment jsdom
import { PreviewId, PreviewLabel, ProjectId, SessionId, WorktreeId } from "@mend/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorktreePreviewsDto } from "#/lib/api";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
if (typeof globalThis.ResizeObserver === "undefined") {
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Reflect.set(globalThis, "ResizeObserver", StubResizeObserver);
}

const WORKTREE = WorktreeId.make("wt-paired-1");
const PROJECT = ProjectId.make("proj-1");
const SESSION = SessionId.make("sess-1");

const startServerPreviewMutate = vi.fn();
const refreshServerPreviewMutate = vi.fn();
const stopServerPreviewMutate = vi.fn();

let mockPreviewsData: WorktreePreviewsDto | undefined;
let mockRuns = false;

vi.mock("#/lib/trpc", () => ({
  useTRPC: () => ({
    services: { list: { pathFilter: () => ({}) } },
    worktrees: { previews: { pathFilter: () => ({}) } },
    sessions: { pathFilter: () => ({}) },
  }),
  useTRPCClient: () => ({
    previews: {
      startServerPreview: { mutate: startServerPreviewMutate },
      refreshServerPreview: { mutate: refreshServerPreviewMutate },
      stopServerPreview: { mutate: stopServerPreviewMutate },
    },
    sessions: {
      runServiceRecipe: { mutate: vi.fn() },
      addService: { mutate: vi.fn() },
      runService: { mutate: vi.fn() },
      resume: { mutate: vi.fn() },
    },
    services: {
      restart: { mutate: vi.fn() },
      stop: { mutate: vi.fn() },
    },
  }),
}));

vi.mock("#/components/session/session-facts", () => ({
  useSessionFacts: () => ({
    viewerId: "alice",
    worktreeName: "paired-feature",
    nameOf: () => "Alice",
  }),
}));

vi.mock("#/lib/phone", () => ({
  usePhone: () => false,
}));

vi.mock("#/lib/previews", async () => {
  const actual = await vi.importActual<typeof import("#/lib/previews")>("#/lib/previews");
  return {
    ...actual,
    usePageAt: () => ({ protocol: "https:", hostname: "app.mend.run" }),
  };
});

vi.mock("./use-workspace-services.ts", () => ({
  useOnMendHost: () => false,
  usePickedService: () => [null, vi.fn()] as const,
  useShownService: () => null,
  useWorkspaceServices: () => ({
    sessions: [],
    services: [],
    offered: [],
    recipes: { isError: false, isFetching: false, error: null, refetch: vi.fn() },
    previews: {
      _tag: "Read" as const,
      placed: { byService: new Map(), byName: new Map(), unplaced: [] },
    },
    previewsRead: { data: mockPreviewsData, isError: false },
    runs: mockRuns,
    ready: true,
    failed: null,
    retry: vi.fn(),
    retrying: false,
    list: { isError: false, isPending: false, isFetching: false, error: null, refetch: vi.fn() },
  }),
}));

import { PreviewBody } from "./preview-view.tsx";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  startServerPreviewMutate.mockReset();
  refreshServerPreviewMutate.mockReset();
  stopServerPreviewMutate.mockReset();
});

const renderPreviewBody = () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const queryClient = new QueryClient();
  act(() =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <PreviewBody
          place={{
            projectId: PROJECT,
            worktreeId: WORKTREE,
            sessionId: SESSION,
          }}
        />
      </QueryClientProvider>,
    ),
  );
  return host;
};

describe("PreviewBody read-only server preview controls (SLNT-1586)", () => {
  it("offers 'Preview on server' when the paired PC workspace is stopped and calls startServerPreview", async () => {
    mockRuns = false;
    mockPreviewsData = {
      previews: [],
      unprepared: null,
      starting: false,
      routing: "domain-https",
      frameSite: "mend.run",
      serverPreviews: [],
    };
    startServerPreviewMutate.mockResolvedValue({
      previewId: PreviewId.make("pv-web"),
      worktreeId: WORKTREE,
      serviceName: "web",
      state: "starting",
      port: null,
      captureN: null,
      captureId: null,
      autoRefresh: true,
      updatedAt: new Date("2026-12-07T18:00:00Z"),
      error: null,
    });

    const el = renderPreviewBody();
    expect(el.textContent).toContain("This workspace isn't running.");
    const buttons = [...el.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Preview on server",
    );
    expect(buttons).toHaveLength(1);
    const button = buttons[0];

    await act(async () => {
      button?.click();
    });

    expect(startServerPreviewMutate).toHaveBeenCalledWith({
      worktreeId: WORKTREE,
      serviceName: null,
      autoRefresh: true,
    });
  });

  it("renders the active read-only server preview even while the workspace is stopped (!runs) and wires Refresh + Stop", async () => {
    mockRuns = false;
    const status = {
      previewId: PreviewId.make("pv-web"),
      worktreeId: WORKTREE,
      serviceName: "web",
      state: "running" as const,
      port: 3000,
      captureN: 3,
      captureId: "cap-3",
      autoRefresh: true,
      updatedAt: new Date("2026-12-07T18:00:00Z"),
      error: null,
    };
    mockPreviewsData = {
      previews: [
        {
          preview: {
            id: PreviewId.make("pv-web"),
            projectId: PROJECT,
            worktreeId: WORKTREE,
            serviceName: "web",
            label: PreviewLabel.make("aaaaaaaaaaaaaaaaaaaaaaaaaa"),
            state: "kept",
            scope: "worktree",
          },
          binding: { _tag: "Unbound", reason: "no-live-attempt" },
          status: ["Server preview (read-only) · capture 3"],
          facts: [
            {
              _tag: "ServerPreview",
              service: "web",
              state: "running",
              captureN: 3,
              observedAt: status.updatedAt,
            },
          ],
          open: "/preview-auth?preview=pv-web&path=%2F",
          boundTo: null,
          serverPreview: status,
        },
      ],
      unprepared: null,
      starting: false,
      routing: "domain-https",
      frameSite: "mend.run",
      serverPreviews: [status],
    };
    refreshServerPreviewMutate.mockResolvedValue({ ...status, captureN: 4 });
    stopServerPreviewMutate.mockResolvedValue({ stopped: true });

    const el = renderPreviewBody();
    // Survives PC offline (!runs): renders the preview iframe rather than the stopped-workspace empty state.
    expect(el.textContent).not.toContain("This workspace isn't running.");
    expect(el.textContent).toContain("Server preview (read-only) · capture 3");
    // Address bar must display web:3000 (never concatenated "webserver").
    const labelText = el.querySelector("label")?.textContent?.trim();
    expect(labelText).toBe("web:3000");
    expect(el.querySelector("iframe")?.getAttribute("src")).toBe(
      "/preview-auth?preview=pv-web&path=%2F",
    );

    const refreshBtn = [...el.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Refresh preview",
    );
    const stopBtn = [...el.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Stop server preview",
    );
    expect(refreshBtn).toBeDefined();
    expect(stopBtn).toBeDefined();

    await act(async () => {
      refreshBtn?.click();
      stopBtn?.click();
    });

    expect(refreshServerPreviewMutate).toHaveBeenCalledWith({
      worktreeId: WORKTREE,
      serviceName: "web",
    });
    expect(stopServerPreviewMutate).toHaveBeenCalledWith({
      worktreeId: WORKTREE,
      serviceName: "web",
    });
  });
});

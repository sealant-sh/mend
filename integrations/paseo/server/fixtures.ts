import type { StatusAttached } from "../shared/status";

/** A Mend session at work, as `mend acp status --json` prints it. Tests only. */
export const attachedStatus = (
  session: Partial<StatusAttached["session"]> = {},
  rest: Partial<Omit<StatusAttached, "session">> = {},
): StatusAttached => ({
  state: "attached",
  acpSessionId: "mend-acp-5b8c",
  server: "mend.example.com",
  session: {
    id: "4f1e2d3c-0000-4000-8000-000000000001",
    title: "Fix the flaky login test",
    harness: "codex",
    status: "running",
    ask: null,
    failure: null,
    activity: { kind: "command", subject: "pnpm test" },
    turnOpen: true,
    ...session,
  },
  change: { files: 3, additions: 120, deletions: 14, openComments: 2 },
  previews: [{ name: "web", state: "Serving", url: "https://web.preview.example.com/" }],
  previewsUnprepared: null,
  services: [
    {
      name: "api",
      state: "healthy",
      url: "https://api.preview.example.com/",
      reach: "link",
      connect: null,
    },
  ],
  links: {
    session: "https://mend.example.com/sessions/4f1e2d3c-0000-4000-8000-000000000001",
    review: "https://mend.example.com/sessions/4f1e2d3c-0000-4000-8000-000000000001/review",
  },
  linksReach: "anywhere",
  ...rest,
});

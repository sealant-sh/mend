// The page's words: the claim, the pillars, the capabilities, the integrations,
// the FAQ, and the install line. Layout lives in page.tsx; the words live here.

import {
  Boxes,
  Cloud,
  Cpu,
  FolderSync,
  Laptop,
  MessagesSquare,
  Pi,
  Plug,
  Network,
  Sparkles,
  Terminal,
  Wand2,
} from "lucide-react";
import type { ReactNode } from "react";

import { BrandIcon } from "#/components/brand-icons";

export const REPO_URL = "https://github.com/sealant-sh/mend";
export const DISCORD_URL = "https://discord.gg/s88CtBSym";
export const DOCS_URL = "https://docs.mend.run";
export const DOCS_INSTALL_URL = `${DOCS_URL}/getting-started/install/`;
const DOCS_REMOTE_URL = `${DOCS_URL}/guides/remote-access/`;
const DOCS_KUBERNETES_URL = `${DOCS_URL}/operate/deploy-kubernetes/`;
export const INSTALL_COMMAND = "npm install --global @sealant/mend";

export const SLOGAN = "Your own cloud for coding agents.";

export const SUBLINE =
  "Keep the AI tools and apps you already use. Mend sits underneath them on hardware you own, running every session in its own worktree and microVM or container. Your dotfiles, skills and bound secrets come along, dev servers show up on localhost with a live preview link for every change, and you can steer the same live session from any app.";
export const REQUIREMENTS_LINE = "Node 22.13+ · Linux or macOS · MicroVMs or Docker";

/** The three commands from nothing to a running session. */
export const START_STEPS: ReadonlyArray<{ command: string; text: string }> = [
  {
    command: "npm install --global @sealant/mend",
    text: "Installs the CLI. Needs Node 22.13 or newer.",
  },
  {
    command: "mend server setup",
    text: "Starts the server on this machine, using native microVMs where available or Docker.",
  },
  {
    command: "mend claude",
    text: "Run it in any repository with a remote. Mend adopts the repository, checks out a worktree and starts the agent in it.",
  },
];

// ── pillars ─────────────────────────────────────────────────────────────────

export interface Pillar {
  readonly label: string;
  readonly title: string;
  readonly body: string;
  readonly examples: string;
}

/** The three layers of tool-agnostic ownership, shown above the deep dive. */
export const PILLARS: ReadonlyArray<Pillar> = [
  {
    label: "Use every app that wins",
    title: "Any app on top",
    body: "The best AI app changes every six months. Use whichever ones fit the moment, even on the same live session, without rebuilding your setup.",
    examples: "T3 Code · Paseo · bb · Zed · VS Code · Terminal · Browser · Phone · Slack",
  },
  {
    label: "Keep your harnesses",
    title: "Any agent inside",
    body: "Harnesses run unchanged on your own logins, with your dotfiles, skills and secrets. Start a session in Codex and pick it up in Claude Code tomorrow.",
    examples: "Claude Code · Codex · Antigravity · OpenCode · Pi",
  },
  {
    label: "Own everything underneath",
    title: "Any hardware below",
    body: "Run in native microVMs on Linux or macOS, in Docker, on Kubernetes or on Boat. Pair your laptop with mend node and move live sessions to the server when you close the lid.",
    examples: "MicroVMs (Linux & macOS) · Docker · Boat · Kubernetes · mend node",
  },
];

// ── capabilities ────────────────────────────────────────────────────────────

export interface Feature {
  readonly title: string;
  readonly body: ReactNode;
}

export const FEATURES: ReadonlyArray<Feature> = [
  {
    title: "Use any harness, from any app",
    body: (
      <>
        <p>
          A new AI coding app takes over every six months. You should not have to pick one, and you
          should not trap your worktrees, secrets and sessions inside whichever tool you use today.
          Mend keeps the repository, the worktree and the live session underneath.
        </p>
        <p>
          Start a session in a terminal or T3 Code, then steer the same live session from Paseo, bb,
          Zed, VS Code, a browser, your phone or Slack. Harnesses such as Claude Code, Codex,
          Antigravity, OpenCode and Pi run unchanged on your own logins, and you can resume a
          conversation across Claude Code and Codex whenever you want.
        </p>
      </>
    ),
  },
  {
    title: "Cloud agents on your own hardware",
    body: (
      <>
        <p>
          Put Mend on a Linux box under your desk, a Mac Mini, a VPS, a Kubernetes cluster or Boat.
          Sessions run in native microVMs on Linux (KVM) and Apple Silicon Macs, or in Docker
          containers wherever VMs are not available. Want local speed at your desk? Pair your laptop
          or workstation with <Cmd>mend node</Cmd>, run sessions locally, and move them to the
          server before you close the lid.
        </p>
        <p>
          Vendor clouds strip away everything that makes your own machine good. Mend brings it
          along. Every session starts with your dotfiles, your skills, bound secrets and your git
          access. Dev servers run as Services and tunnel to the same port on the machine you attach
          from, so <Cmd>localhost:5173</Cmd> points straight at the agent's dev server.
        </p>
      </>
    ),
  },
  {
    title: "All your sessions and worktrees in one place",
    body: (
      <>
        <p>
          Agent sessions spread out fast. Some live on a laptop, some on a desktop, a few in tmux
          panes next to worktrees nobody remembers making. Mend keeps every project, worktree and
          session under one roof. Adopt a repository once and every session checks out its own
          worktree from Mend's store.
        </p>
        <p>
          Open the web app, T3 Code, an ACP client or run <Cmd>mend sessions</Cmd> and it is all in
          one live list. You can see every project and session, which ones are running and which are
          waiting on you, from your desk or your phone.
        </p>
      </>
    ),
  },
  {
    title: "A live link to every change",
    body: (
      <>
        <p>
          When a session changes your app, Mend gives you a link to that change running live. You do
          not check out a branch or start anything yourself. Open the link and try it.
        </p>
        <p>
          The link shows up wherever Mend reports on the session: in Slack, in the web app, in your
          ACP client and on your phone. Most of the time you know whether a change works before you
          read a line of the diff.
        </p>
      </>
    ),
  },
  {
    title: "One server for your whole team",
    body: (
      <>
        <p>
          Put Mend on one server and invite the team with <Cmd>mend invite</Cmd>. Share a project
          with everyone or keep it to yourself. Everyone's sessions sit side by side, so you can
          open a teammate's session, see where it is at and read its change.
        </p>
        <p>
          Each person signs in with their own Claude, Codex, Antigravity and GitHub accounts and
          brings their own dotfiles and skills. Only a session's owner types into it, until they
          turn on shared control and a teammate can pick it up and keep going. In Slack, anyone on
          the team can ask <Cmd>@mend</Cmd> for work and follow up on it in the thread.
        </p>
      </>
    ),
  },
  {
    title: "Code review that knows more than the diff",
    body: (
      <>
        <p>
          Mend gives you the kind of review you would pay CodeRabbit for, running on your own
          hardware and your own Claude or Codex subscription. There is no per-seat review bill, and
          your code never goes to another review service.
        </p>
        <p>
          Sealant's runtime, sealantd, records every session as it runs: the prompts, the commands
          the agent ran, what they printed, and the order the files changed in. Mend reads the
          change against that full record and gives you review comments with suggested fixes, plus a
          tour that walks you through the change in the order it was written.
        </p>
      </>
    ),
  },
  {
    title: "Ask in Slack, get a live preview and a pull request",
    body: (
      <p>
        Mention <Cmd>@mend</Cmd> in a thread and it starts a session for you, in the project it
        reads from the message, the thread or the channel default. When the work finishes, Mend
        replies in the thread with a link to the change running live, so you can try it right from
        Slack. If the request asked for a change, Mend also pushes it to a branch and opens a pull
        request. It never merges and never force-pushes.
      </p>
    ),
  },
];

// ── integrations ────────────────────────────────────────────────────────────

export interface Integration {
  readonly name: string;
  readonly icon: ReactNode;
  readonly body: ReactNode;
  readonly fact: string;
}

export interface IntegrationGroup {
  readonly label: string;
  readonly items: ReadonlyArray<Integration>;
}

const brand = (name: Parameters<typeof BrandIcon>[0]["name"]) => (
  <BrandIcon name={name} className="size-[18px]" />
);
const glyph = (Icon: typeof Terminal) => <Icon className="size-[18px]" aria-hidden="true" />;

export const INTEGRATION_GROUPS: ReadonlyArray<IntegrationGroup> = [
  {
    label: "Harnesses",
    items: [
      {
        name: "Claude Code",
        icon: brand("claude"),
        body: "Runs unchanged in its own workspace, on your Claude login.",
        fact: "mend claude",
      },
      {
        name: "Codex",
        icon: brand("openai"),
        body: "The Codex CLI on your ChatGPT login. Resume across Codex and Claude Code.",
        fact: "mend codex",
      },
      {
        name: "Antigravity",
        icon: glyph(Sparkles),
        body: "Run Google Antigravity inside Mend workspaces on your Google login.",
        fact: "mend antigravity · mend agy",
      },
      {
        name: "OpenCode",
        icon: brand("opencode"),
        body: "Gets a worktree, a session record and a review like the others.",
        fact: "mend opencode",
      },
      {
        name: "Pi",
        icon: glyph(Pi),
        body: "The Pi coding harness, with the same worktree, workspace and review as the rest.",
        fact: "mend pi",
      },
    ],
  },
  {
    label: "Apps and ACP clients",
    items: [
      {
        name: "T3 Code",
        icon: glyph(MessagesSquare),
        body: "Keep T3 Code as your interface. Threads, queue, approvals, diffs and terminal run against sessions on your Mend server.",
        fact: "mend server setup --t3-gateway",
      },
      {
        name: "Paseo",
        icon: glyph(Plug),
        body: "Drive live Mend sessions from Paseo over ACP with our plugin, complete with embedded Mend views and live previews.",
        fact: "mend acp · Paseo plugin",
      },
      {
        name: "bb",
        icon: glyph(Plug),
        body: "Connect bb straight to Mend over ACP, with diffs, services and live previews embedded inside bb.",
        fact: "mend acp · bb plugin",
      },
      {
        name: "Zed and ACP",
        icon: glyph(Plug),
        body: "Any Agent Client Protocol app works through mend acp, keeping worktrees, bound secrets and previews on Mend.",
        fact: "mend acp · Zed · ACP",
      },
      {
        name: "VS Code",
        icon: brand("vscode"),
        body: "Our extension on the VS Code Marketplace. Open any session's workspace over Remote-SSH and keep terminal agents linked to the session.",
        fact: "VS Code Marketplace · Remote-SSH",
      },
      {
        name: "Terminal, web and phone",
        icon: glyph(Terminal),
        body: "Attach from any terminal, inspect workspaces with mend shell, open the web app, or pair your phone for previews and approvals.",
        fact: "mend attach · mend shell · mend pair",
      },
    ],
  },
  {
    label: "Team and shipping",
    items: [
      {
        name: "Slack",
        icon: brand("slack"),
        body: "Ask @mend in a thread and get the session's status, a preview link and the pull request back.",
        fact: "@mend <request>",
      },
      {
        name: "GitHub",
        icon: brand("github"),
        body: "Push a session's change and open or update its pull request. gh works inside sessions.",
        fact: "mend land · mend connect github",
      },
      {
        name: "Any Git host",
        icon: brand("git"),
        body: "Adopt any repository reachable over SSH or HTTPS, with a Mend key or your SSH agent.",
        fact: "mend adopt <url>",
      },
    ],
  },
  {
    label: "Your environment",
    items: [
      {
        name: "Dotfiles",
        icon: glyph(FolderSync),
        body: "One command picks up your shell, git and editor config from this machine, and every session starts with it. Keep a dotfiles repo? Point Mend at it and it applies it with stow, chezmoi or a plain copy.",
        fact: "mend dotfiles sync --all",
      },
      {
        name: "Agent skills",
        icon: glyph(Wand2),
        body: "Push your skills library, per person or per project. Every session gets it at launch.",
        fact: "mend skills push",
      },
      {
        name: "Workspace images",
        icon: glyph(Boxes),
        body: "Arch, Ubuntu, Fedora or Nix, or your own OCI image as the base, with any packages you want on top.",
        fact: "arch · ubuntu · fedora · nix · oci",
      },
    ],
  },
  {
    label: "Where it runs",
    items: [
      {
        name: "MicroVMs",
        icon: glyph(Cpu),
        body: "Native microVMs on Linux (KVM) and Apple Silicon Macs, isolating each workspace in its own Linux VM.",
        fact: "mend server setup --session-runtime host-vm",
      },
      {
        name: "Docker",
        icon: brand("docker"),
        body: "Container workspaces on any Linux box under your desk, home server or VPS, including hosts without KVM.",
        fact: "mend server setup",
      },
      {
        name: "Boat",
        icon: glyph(Cloud),
        body: "Isolated cloud microVMs backed by Boat, with the same worktrees, bound secrets and live previews.",
        fact: "mend boat connect",
      },
      {
        name: "Kubernetes",
        icon: brand("kubernetes"),
        body: "A Helm chart for teams, running sessions in cluster workspaces.",
        fact: "deploy/helm/mend",
      },
      {
        name: "Paired computers",
        icon: glyph(Laptop),
        body: "Pair your laptop or workstation with your server, run sessions on local hardware, and move them to the server before you close the lid.",
        fact: "mend node pair · mend move",
      },
      {
        name: "Private network",
        icon: glyph(Network),
        body: "A LAN, a VPN or a tailnet. You declare how the server is reached, and Mend checks what it actually sees.",
        fact: "loopback · private · public",
      },
    ],
  },
];

// ── FAQ ─────────────────────────────────────────────────────────────────────

export const FAQ: ReadonlyArray<{ q: string; a: ReactNode }> = [
  {
    q: "What is Mend?",
    a: (
      <p>
        Your own cloud for coding agents. Mend keeps every project, worktree and session on hardware
        you run, with each session isolated in its own microVM or container. You bring your own
        harnesses, such as Claude Code, Codex, Antigravity, OpenCode or Pi, and steer live sessions
        from whichever apps you like: T3 Code, Paseo, bb, Zed, VS Code, a terminal, a browser, your
        phone or Slack.
      </p>
    ),
  },
  {
    q: "How is this different from T3 Code, OpenCode or Paseo?",
    a: (
      <>
        <p>
          Those are the tools and apps you work with an agent in. Mend sits underneath them. It runs
          your workspaces on hardware you pick, keeps every repo and worktree in one place, brings
          your dotfiles and secrets along, and lets you switch apps or use several at once on the
          same live session.
        </p>
        <p>
          T3 Code connects straight to your Mend server through{" "}
          <code>mend server setup --t3-gateway</code>. Paseo, bb, Zed and other ACP-compatible apps
          connect through <code>mend acp</code>. Claude Code, Codex, Antigravity, OpenCode and Pi
          run as harnesses inside Mend.
        </p>
      </>
    ),
  },
  {
    q: "How is this different from hosted cloud agents?",
    a: (
      <p>
        Hosted cloud agents run on a vendor's machines, usually in a bare sandbox, and mostly show
        you the end result. With Mend the agent runs on hardware you pick, in a microVM or container
        you can attach to while it works. It starts with your dotfiles, your skills, your bound
        secrets and your git access, and its dev servers show up on your own localhost.
      </p>
    ),
  },
  {
    q: "Does it replace Claude Code, Codex or Antigravity?",
    a: (
      <p>
        No. Each harness runs unchanged in its own workspace, on your own login. Mend starts it in a
        worktree, keeps its full record, and gives you ways back in from any app.{" "}
        <code>mend resume --with</code> moves a conversation between Claude Code and Codex.
      </p>
    ),
  },
  {
    q: "What do I need to run it?",
    a: (
      <>
        <p>
          Node.js 22.13 or newer. The machine that hosts the server runs native microVMs on Linux
          with KVM and on Apple Silicon Macs, or Docker containers on any Linux or macOS host.
        </p>
        <p>
          Install with <code>{INSTALL_COMMAND}</code>, then run <code>mend server setup</code>. The{" "}
          <a href={DOCS_INSTALL_URL}>install guide</a> covers the rest.
        </p>
      </>
    ),
  },
  {
    q: "Can I run sessions on my laptop and move them to a server?",
    a: (
      <p>
        Yes. Pair a laptop or desktop with <code>mend node pair</code> to run sessions locally at
        full speed while keeping them in the same project list. When you are ready to step away, run{" "}
        <code>mend move</code> or use the web app to move a live session onto your server. If your
        laptop goes to sleep first, you can continue on the server and recover any unsaved edits
        once it wakes back up.
      </p>
    ),
  },
  {
    q: "Can I work in VS Code?",
    a: (
      <>
        <p>
          Yes. The Mend extension lists your projects and sessions in the activity bar. Opening one
          connects VS Code to the session's workspace over Remote-SSH, so the integrated terminal
          runs inside the workspace, and Mend records a <code>claude</code> or <code>codex</code>{" "}
          you start there. It can also take over a session running somewhere else and resume the
          conversation in the editor's terminal.
        </p>
        <p>
          It is published on the VS Code Marketplace. Search for Mend by Sealant in the Extensions
          view to install it.
        </p>
      </>
    ),
  },
  {
    q: "How much does it cost?",
    a: (
      <p>
        Nothing. Mend is open source under the Apache-2.0 license, and there is no hosted service to
        pay for. You bring the hardware and your own agent subscriptions.
      </p>
    ),
  },
  {
    q: "Where does my code run, and what leaves my machine?",
    a: (
      <p>
        Sessions run in microVMs or containers on your Mend server, or on a computer you paired with{" "}
        <code>mend node</code>. Mend sends no telemetry by default and uploads no code. Your agent
        talks to its model provider as it always does. Slack and GitHub only come into it when you
        connect them.
      </p>
    ),
  },
  {
    q: "Does Mend use AI itself?",
    a: (
      <p>
        Yes, in a few places. Mend uses inference to name sessions, read a change and draft review
        comments, write summaries, and work out what a Slack request is asking. It runs on the
        Claude or Codex account you connected. Mend ships no model keys and has no model of its own.
        Its comments are drafts, and nothing goes to the agent until you send it.
      </p>
    ),
  },
  {
    q: "Do I need GitHub?",
    a: (
      <p>
        No. Mend adopts any Git repository reachable over SSH or HTTPS, and review works on the
        local change before anything is committed. GitHub comes in when you want <code>gh</code>{" "}
        inside sessions, or want Mend to push a branch and open a pull request.
      </p>
    ),
  },
  {
    q: "Will Mend merge my pull requests?",
    a: (
      <p>
        No. <code>mend land</code> pushes the session's change to a branch on origin and opens or
        updates a pull request. It never merges, never force-pushes, and never moves the session's
        own branch. It prints what was pushed and the pull request status GitHub returned.
      </p>
    ),
  },
  {
    q: "Can I use it from my phone?",
    a: (
      <p>
        Yes. <code>mend pair</code> prints a QR code. Scan it and your sessions, the live terminal,
        previews and code review open on your phone. The phone has to reach the server, usually over
        a private network. The <a href={DOCS_REMOTE_URL}>remote access guide</a> covers the setups.
      </p>
    ),
  },
  {
    q: "Can my team share one instance?",
    a: (
      <p>
        Yes. The first account owns the instance and invites the rest with <code>mend invite</code>.
        Each person connects their own Claude, Codex, Antigravity and GitHub accounts. A project is
        private to whoever made it or shared with everyone, and only a session's owner can type into
        it unless they turn on shared control. For bigger teams there is a{" "}
        <a href={DOCS_KUBERNETES_URL}>Kubernetes deployment</a>.
      </p>
    ),
  },
  {
    q: "Can I put it on the public internet?",
    a: (
      <p>
        We would rather you did not. Mend listens on loopback by default and is meant to be reached
        over a LAN, a VPN or a tailnet. There is a public mode, but it refuses to start while its
        exposure checklist has open items. The checklist compares what you declared with what Mend
        actually found on the network.
      </p>
    ),
  },
  {
    q: "How does Mend relate to Sealant?",
    a: (
      <p>
        Sealant is the runtime underneath. It runs the workspaces and writes each session's record.
        Mend talks to it only through its public SDK. Sealant ships inside Mend's server image, so
        you install and upgrade Mend alone.
      </p>
    ),
  },
];

// ── shared chrome ───────────────────────────────────────────────────────────

export function Cmd({ children }: { children: ReactNode }) {
  return (
    <code className="font-mono text-[0.87em] tracking-[-0.02em] text-foreground [word-spacing:-0.2em]">
      {children}
    </code>
  );
}

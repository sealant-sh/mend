import starlight from "@astrojs/starlight";
import mermaid from "astro-mermaid";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://docs.mend.run",
  integrations: [
    mermaid({ autoTheme: true, enableLog: false }),
    starlight({
      title: "Mend",
      description: "Documentation for the local-first agent workbench.",
      logo: {
        light: "./src/assets/mend-mark-light.svg",
        dark: "./src/assets/mend-mark-dark.svg",
        replacesTitle: false,
      },
      social: [
        {
          icon: "github",
          label: "Mend on GitHub",
          href: "https://github.com/sealant-sh/mend",
        },
        {
          icon: "discord",
          label: "Mend Discord",
          href: "https://discord.gg/y7r7V3W5",
        },
      ],
      head: [
        {
          tag: "link",
          attrs: {
            rel: "alternate",
            type: "text/markdown",
            href: "/llms.txt",
            title: "Mend documentation for LLMs",
          },
        },
      ],
      customCss: ["./src/styles/custom.css"],
      sidebar: [
        {
          label: "Start here",
          items: [
            { label: "Introduction", slug: "index" },
            { label: "How Mend works", slug: "concepts/how-mend-works" },
            { label: "Install Mend", slug: "getting-started/install" },
            { label: "Use your own coding agent", slug: "guides/your-coding-agent" },
            { label: "Try a preview", slug: "getting-started/try-a-preview" },
            { label: "Connect provider accounts", slug: "guides/provider-accounts" },
            { label: "Services through Executor", slug: "guides/executor" },
            { label: "Use your own MCP servers", slug: "guides/mcp-servers" },
            { label: "How Mend handles your logins", slug: "concepts/provider-logins" },
            { label: "Managing subscriptions", slug: "concepts/subscriptions" },
            { label: "Adopt a project", slug: "getting-started/adopt-project" },
            { label: "Start a session", slug: "getting-started/first-session" },
            { label: "Hand off local work", slug: "guides/hand-off-local-work" },
            { label: "Import from T3 Code", slug: "guides/import-from-t3-code" },
          ],
        },
        {
          label: "Work with changes",
          items: [
            { label: "Review a change", slug: "guides/review-a-change" },
            { label: "Proof artifacts (design)", slug: "guides/proof-artifacts" },
            { label: "Land a change", slug: "guides/land-a-change" },
            {
              label: "Several repositories in one session",
              slug: "guides/repositories-in-a-session",
            },
          ],
        },
        {
          label: "Clients",
          items: [
            { label: "Work from another device", slug: "guides/remote-access" },
            { label: "Drive Mend from your own automation", slug: "guides/automation" },
            { label: "Terminal dashboard", slug: "clients/terminal" },
            { label: "Desktop app", slug: "clients/desktop" },
            { label: "VS Code extension", slug: "clients/vscode" },
            { label: "Phone", slug: "clients/phone" },
          ],
        },
        {
          label: "Project setup",
          items: [
            { label: "Setup session (design)", slug: "guides/setup-session" },
            { label: "Generate a feature map", slug: "guides/feature-map" },
            { label: "Session environments", slug: "guides/project-environment" },
            { label: "Workspace images", slug: "guides/workspace-images" },
            { label: "Variables and secrets", slug: "guides/environment-variables" },
            { label: "Dotfiles", slug: "guides/dotfiles" },
            { label: "Secret files", slug: "guides/secret-files" },
            { label: "Git access", slug: "guides/git-access" },
            { label: "Development services", slug: "guides/services" },
            { label: "Resources", slug: "guides/resources" },
            { label: "Skills", slug: "guides/skills" },
            { label: "Your pi setup", slug: "guides/pi" },
            { label: "Agent memory", slug: "guides/agent-memory" },
          ],
        },
        {
          label: "Organizations",
          items: [
            { label: "Organizations and members", slug: "organizations/overview" },
            { label: "Folders", slug: "organizations/folders" },
            { label: "Access policies", slug: "organizations/access-policies" },
          ],
        },
        {
          label: "Integrations",
          items: [
            { label: "Slack", slug: "integrations/slack" },
            { label: "Executor", slug: "integrations/executor" },
            { label: "Sentry", slug: "integrations/sentry" },
            { label: "t3code", slug: "integrations/t3code" },
            { label: "bb, Paseo and Zed", slug: "integrations/acp" },
          ],
        },
        {
          label: "Operate",
          items: [
            { label: "Deploy on a VPS", slug: "operate/deploy-vps" },
            { label: "Mac mini and VS Code", slug: "operate/mac-mini-vscode" },
            { label: "Install Mend with Nix", slug: "operate/nix" },
            { label: "Run sessions on Boat", slug: "operate/boat" },
            { label: "Run each workspace in a VM", slug: "operate/host-vm" },
            { label: "Run sessions on your own computer", slug: "operate/local-compute" },
            { label: "Deploy on Kubernetes", slug: "operate/deploy-kubernetes" },
            { label: "Exposure and the public gate", slug: "operate/exposure" },
            { label: "Per-person workspaces", slug: "operate/per-person-workspaces" },
            { label: "npm mirror", slug: "operate/npm-mirror" },
            { label: "Docker mirror", slug: "operate/docker-mirror" },
            { label: "Backup and recovery", slug: "operate/backup-and-recovery" },
            { label: "Upgrade to 0.36", slug: "operate/upgrade-to-0-36" },
            { label: "Troubleshooting", slug: "operate/troubleshooting" },
          ],
        },
        {
          label: "Concepts",
          items: [
            { label: "Product model", slug: "concepts/product-model" },
            { label: "Context", slug: "concepts/context" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Feature status", slug: "reference/feature-status" },
            { label: "Known issues", slug: "reference/known-issues" },
            { label: "Release notes", slug: "reference/release-notes" },
            { label: "CLI", slug: "reference/cli" },
            { label: "Server environment", slug: "reference/server-environment" },
            { label: "Product language", slug: "reference/product-language" },
          ],
        },
      ],
    }),
  ],
});

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));

/** Every file under `dir`, for the build's name. */
const filesOf = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) return [];
    return statSync(full).isDirectory() ? filesOf(full) : [full];
  });

/**
 * The build's name: `MEND_BUILD_ID` when the build is given one, else a hash of the sources, the
 * kit and the lockfile. A page knows the build it came from, and compares it with the one the
 * server serves when a file of its own is missing (`src/lib/updated.ts`).
 */
const buildId = (): string => {
  const given = process.env["MEND_BUILD_ID"];
  if (given !== undefined && given !== "") return given;
  const hash = createHash("sha256");
  for (const file of [...filesOf(join(here, "src")), ...filesOf(join(here, "ui", "src")), join(here, "pnpm-lock.yaml"), join(here, "index.html"), join(here, "terminal.html")].sort()) {
    hash.update(relative(here, file));
    hash.update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 16);
};

const BUILD = buildId();

/** The build's name in the page, where a newer page's can be read without running it. */
const buildMeta = (): Plugin => ({
  name: "mend-build-meta",
  transformIndexHtml: (html) => html.replace("%MEND_BUILD%", BUILD),
});

export default defineConfig({
  plugins: [react(), tailwindcss(), buildMeta()],
  define: { "import.meta.env.MEND_BUILD": JSON.stringify(BUILD) },
  resolve: {
    alias: { "#": join(here, "src") },
  },
  build: {
    outDir: "dist",
    assetsDir: "assets",
    // The server serves files from memory; nothing is inlined into the page, which the content
    // policy would refuse.
    assetsInlineLimit: 0,
    sourcemap: false,
    target: "es2022",
    modulePreload: { polyfill: false },
    // The first load's budget is scripts/budget.mjs's, gzipped; Vite's own warning counts raw bytes.
    chunkSizeWarningLimit: 1024,
    // Two pages: the console, and the terminal's frame, a document of its own the console embeds
    // sandboxed (docs/blood-terminals.md). Vite's manifest says which files the frame loads, for
    // scripts/manifest.mjs to name them to the server.
    manifest: true,
    rollupOptions: {
      input: { main: join(here, "index.html"), terminal: join(here, "terminal.html") },
    },
  },
  server: {
    // `pnpm dev` against a server on this machine: the API and the console from one origin, as
    // in production, so cookies and the origin rule work as they will.
    proxy: Object.fromEntries(
      ["/auth", "/invitations", "/org", "/projects", "/sessions", "/keys", "/logins", "/machines", "/operator", "/health", "/approve"].map((p) => [
        p,
        { target: process.env["MEND_DEV_SERVER"] ?? "http://127.0.0.1:8470", changeOrigin: false },
      ]),
    ),
  },
});

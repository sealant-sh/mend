import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the pictures of every state go, with their contact sheet. */
export const STATES_DIR = fileURLToPath(new URL("./.out/states/", import.meta.url));

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/**
 * The contact sheet: every picture of every state on one page, a row for each state, so a person
 * reviews them side by side. Written after the suite, from the pictures it made.
 */
export const writeSheet = (dir = STATES_DIR): string | null => {
  if (!existsSync(dir)) return null;
  const pictures = readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
  if (pictures.length === 0) return null;
  const byState = new Map<string, string[]>();
  for (const p of pictures) {
    const state = p.split("--")[0] ?? p;
    byState.set(state, [...(byState.get(state) ?? []), p]);
  }
  const order = ["desktop--light", "desktop--dark", "phone--light", "phone--dark"];
  const rows = [...byState.entries()]
    .map(([state, files]) => {
      const cells = order
        .map((o) => files.find((f) => f.endsWith(`--${o}.png`)))
        .map((f, i) => (f === undefined ? "<td></td>" : `<td><a href="${esc(f)}"><img loading="lazy" src="${esc(f)}" alt="${esc(`${state}, ${order[i]}`)}"></a></td>`))
        .join("");
      return `<tr><th id="${esc(state)}"><a href="#${esc(state)}">${esc(state)}</a></th>${cells}</tr>`;
    })
    .join("\n");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Mend console: every state</title>
<style>body{font:14px/1.4 system-ui,sans-serif;margin:16px;background:#eceef1;color:#111827}table{border-collapse:collapse}th{text-align:left;vertical-align:top;padding:8px;width:12rem;font-weight:600}td{padding:6px;vertical-align:top}img{width:320px;border:1px solid #d1d5db;background:#fff}td:nth-child(4) img,td:nth-child(5) img{width:130px}</style>
<h1>Mend console: every state</h1><p>${byState.size} states, ${pictures.length} pictures: desktop (1280 px) light and dark, phone (390 px) light and dark. Made-up data only.</p>
<table><tr><th>State</th><th>Desktop, light</th><th>Desktop, dark</th><th>Phone, light</th><th>Phone, dark</th></tr>
${rows}
</table></html>`;
  const out = join(dir, "index.html");
  writeFileSync(out, html);
  return out;
};

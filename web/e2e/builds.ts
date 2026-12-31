import { fileURLToPath } from "node:url";

const out = fileURLToPath(new URL("./.out/", import.meta.url));

/** The suite's builds of the console, by the name each is built under. */
export const BUILDS = {
  "e2e-a": `${out}build-a`,
  "e2e-b": `${out}build-b`,
} as const;

export const BUILD_A = BUILDS["e2e-a"];
export const BUILD_B = BUILDS["e2e-b"];

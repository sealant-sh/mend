import { dockerReady, fixtureImage } from "./xvnc.ts";

/**
 * Builds the Docker fixtures once, before any file runs, so no file's budget pays for apt. A
 * failed build is left to the files that need the image, which build it again and report it.
 *
 * `MEND_TEST_FIXTURE_PREBUILD=0` turns the prebuild off for a run that picks cases needing no
 * image: the S3 contract runner (scripts/test-s3-contract.mjs) gives its suite two minutes, and a
 * cold build on its runner once took all of them (SLNT-1674).
 */
export default function setup(): void {
  if (!dockerReady || process.env["MEND_TEST_FIXTURE_PREBUILD"] === "0") return;
  try {
    fixtureImage("screen");
    fixtureImage("xvnc");
  } catch {}
}

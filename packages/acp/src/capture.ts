import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { captureCheckout, type LeftOut, machineName } from "@mend/local-git/handoff";
import { Context, Duration, Effect, Layer, Option, Schema } from "effect";

/** A copy of the checkout Mend could not make, in words for the tool. */
export class CaptureRefused extends Schema.TaggedError<CaptureRefused>()("CaptureRefused", {
  message: Schema.String,
}) {}

/** What a capture is asked to copy. */
export const CaptureJob = Schema.Struct({
  checkout: Schema.String,
  defaultBranch: Schema.NullOr(Schema.String),
  maxFileBytes: Schema.Number,
  cutAt: Schema.String,
  /** A folder the caller made for this capture alone, and removes after. */
  scratchParent: Schema.String,
});
export type CaptureJob = typeof CaptureJob.Type;

/** A file a handoff left in the folder, and why. */
export const LeftOutSchema = Schema.Union([
  Schema.Struct({ path: Schema.String, reason: Schema.Literal("env") }),
  Schema.Struct({ path: Schema.String, reason: Schema.Literal("ignored-env") }),
  Schema.Struct({
    path: Schema.String,
    reason: Schema.Literal("over-limit"),
    bytes: Schema.Number,
  }),
  Schema.Struct({ path: Schema.String, reason: Schema.Literal("filter"), filter: Schema.String }),
]);

/** What a capture made: the bundle's path inside the scratch folder, or why there is none. */
export const CaptureJobResult = Schema.Union([
  Schema.TaggedStruct("packed", {
    bundlePath: Schema.String,
    /** The snapshot commit W: what Mend tells one handoff from another. */
    snapshot: Schema.String,
    leftOut: Schema.Array(LeftOutSchema),
  }),
  Schema.TaggedStruct("refused", { message: Schema.String }),
]);
export type CaptureJobResult = typeof CaptureJobResult.Type;

const decodeJob = Schema.decodeUnknownSync(Schema.fromJsonString(CaptureJob));
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(CaptureJobResult));

/**
 * Capture and pack the checkout into `scratchParent`, on this thread: git runs under spawnSync,
 * so this blocks the thread until git is done. The caller removes `scratchParent` after.
 */
export const runCaptureJob = (job: CaptureJob): CaptureJobResult => {
  const captured = captureCheckout({
    checkout: job.checkout,
    defaultBranch: job.defaultBranch,
    machine: machineName(),
    maxFileBytes: job.maxFileBytes,
    envFiles: "exclude",
    cutAt: new Date(job.cutAt),
    scratchParent: job.scratchParent,
  });
  if (captured._tag !== "captured")
    return {
      _tag: "refused",
      message: captured._tag === "refused" ? captured.message : "The copy was interrupted",
    };
  const packed = captured.capture.pack();
  if (packed._tag !== "packed") {
    captured.capture.dispose();
    return {
      _tag: "refused",
      message: packed._tag === "refused" ? packed.message : "The copy was interrupted",
    };
  }
  return {
    _tag: "packed",
    bundlePath: packed.bundlePath,
    snapshot: captured.capture.summary.worktree,
    leftOut: captured.capture.summary.leftOut,
  };
};

/**
 * `mend acp capture-checkout`: one job as JSON on stdin, its result as JSON on stdout. The ACP
 * process runs the capture in this child so its own thread keeps reading the tool's messages.
 */
export const captureChildMain = (input: string): string => {
  let result: CaptureJobResult;
  try {
    result = runCaptureJob(decodeJob(input));
  } catch (error) {
    result = {
      _tag: "refused",
      message: `The copy could not be made: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return JSON.stringify(result);
};

/** What the ACP process sends Mend: the bundle, its snapshot commit, and what stayed in the folder. */
export interface CapturedBundle {
  readonly bundle: Uint8Array;
  /**
   * The snapshot commit W, which Mend replays a handoff by. It covers the folder's files, HEAD, the
   * branch, the default branch's tip and the cut time: the same folder cut at the same time is the
   * same W.
   */
  readonly snapshot: string;
  readonly leftOut: ReadonlyArray<LeftOut>;
}

/** The capture's own folder, made for the job and removed however it ends. */
const scratchFolder = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-capture-"))),
  (folder) => Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })),
);

/** Read the bundle back, only from inside the capture's own folder. */
const bundleOf = (folder: string, result: CaptureJobResult) =>
  Effect.gen(function* () {
    if (result._tag === "refused") return yield* new CaptureRefused({ message: result.message });
    const bundlePath = result.bundlePath;
    return yield* Effect.try({
      try: (): CapturedBundle => {
        const real = fs.realpathSync(bundlePath);
        if (!real.startsWith(`${fs.realpathSync(folder)}${path.sep}`))
          throw new Error("the bundle is outside the capture's folder");
        return {
          bundle: new Uint8Array(fs.readFileSync(real)),
          snapshot: result.snapshot,
          leftOut: result.leftOut,
        };
      },
      catch: () => new CaptureRefused({ message: "The handoff bundle could not be read back" }),
    });
  });

type Job = Omit<CaptureJob, "scratchParent">;

const withScratch =
  (run: (job: CaptureJob) => Effect.Effect<CaptureJobResult, CaptureRefused>) => (job: Job) =>
    Effect.scoped(
      Effect.gen(function* () {
        const folder = yield* scratchFolder;
        return yield* bundleOf(folder, yield* run({ ...job, scratchParent: folder }));
      }),
    );

/** How long a stopped capture has to end after SIGTERM, and again after SIGKILL. */
export const KILL_AFTER = Duration.seconds(2);

/** Run `command` with `input` on stdin; its stdout once it exits. Interrupting kills its group. */
const runChild = (command: ReadonlyArray<string>, input: string) =>
  Effect.callback<string, CaptureRefused>((resume) => {
    const [file, ...args] = command;
    if (file === undefined) {
      resume(Effect.fail(new CaptureRefused({ message: "No command to copy the folder with" })));
      return;
    }
    // Its own process group: a stop ends the git it runs too, not only the child.
    const child = spawn(file, args, { detached: true, stdio: ["pipe", "pipe", "inherit"] });
    const out: Array<Buffer> = [];
    // Set when writing the job failed for a reason other than the child having stopped reading.
    let inputFailed: Error | undefined;
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", (error) =>
      resume(
        Effect.fail(new CaptureRefused({ message: `The copy could not start: ${error.message}` })),
      ),
    );
    child.on("close", (code) =>
      resume(
        code !== 0
          ? Effect.fail(new CaptureRefused({ message: `The copy stopped (exit ${String(code)})` }))
          : inputFailed !== undefined
            ? Effect.fail(
                new CaptureRefused({
                  message: `The copy could not read its job: ${inputFailed.message}`,
                }),
              )
            : Effect.succeed(Buffer.concat(out).toString("utf8")),
      ),
    );
    // A child that exits before reading its job breaks the pipe: its exit code above is the
    // answer. Unhandled, the stream's error would end the whole process.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") inputFailed = error;
    });
    child.stdin.end(input);
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const signal = (name: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, name);
      } catch {
        child.kill(name);
      }
    };
    const exit = Effect.promise(() => exited).pipe(Effect.timeoutOption(KILL_AFTER));
    // A stop ends the child and its git, and waits for them: SIGTERM, then SIGKILL if they stay.
    return Effect.gen(function* () {
      if (child.exitCode !== null || child.signalCode !== null) return;
      signal("SIGTERM");
      if (Option.isSome(yield* exit)) return;
      signal("SIGKILL");
      yield* exit;
    });
  });

/**
 * A copy of the person's checkout, packed into a bundle Mend takes (`mend handoff`, ADR 0005).
 * The checkout's index and refs are never touched.
 */
export class CheckoutCapture extends Context.Service<
  CheckoutCapture,
  {
    readonly capture: (job: Job) => Effect.Effect<CapturedBundle, CaptureRefused>;
  }
>()("@mend/acp/CheckoutCapture") {
  /**
   * In a child process (`command` runs `mend acp capture-checkout`), so the ACP process keeps
   * reading stdin, answering a cancel or a second session while git works.
   */
  static readonly layerChild = (command: ReadonlyArray<string>): Layer.Layer<CheckoutCapture> =>
    Layer.succeed(
      CheckoutCapture,
      CheckoutCapture.of({
        capture: withScratch((job) =>
          runChild(command, JSON.stringify(job)).pipe(
            Effect.flatMap((output) =>
              decodeResult(output.trim()).pipe((decoded) =>
                decoded._tag === "Some"
                  ? Effect.succeed(decoded.value)
                  : Effect.fail(
                      new CaptureRefused({
                        message: "The copy answered in a shape this mend cannot read",
                      }),
                    ),
              ),
            ),
          ),
        ),
      }),
    );

  /** On this thread, blocking it while git runs: for tests, and tools that send nothing meanwhile. */
  static readonly layerInProcess: Layer.Layer<CheckoutCapture> = Layer.succeed(
    CheckoutCapture,
    CheckoutCapture.of({
      capture: withScratch((job) => Effect.sync(() => runCaptureJob(job))),
    }),
  );
}

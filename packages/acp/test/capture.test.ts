import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";

import { CheckoutCapture } from "../src/capture.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("CheckoutCapture.layerChild", () => {
  it.live(
    "stops a child that ignores SIGTERM with SIGKILL, and waits until it is gone",
    () =>
      Effect.gen(function* () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-capture-kill-"));
        const pidFile = path.join(dir, "pid");
        // SIGTERM ignored, and still ignored after exec: only SIGKILL ends it.
        const capturing = yield* Effect.gen(function* () {
          const capture = yield* CheckoutCapture;
          return yield* capture.capture({
            checkout: dir,
            defaultBranch: null,
            maxFileBytes: 1,
            cutAt: new Date().toISOString(),
          });
        }).pipe(
          Effect.provide(
            CheckoutCapture.layerChild([
              "sh",
              "-c",
              `trap '' TERM; echo $$ > ${pidFile}; exec sleep 30`,
            ]),
          ),
          Effect.forkChild,
        );
        while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8").trim() === "")
          yield* Effect.sleep("20 millis");
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        expect(alive(pid)).toBe(true);
        yield* Fiber.interrupt(capturing);
        // The interrupt returned only once the child was gone.
        expect(alive(pid)).toBe(false);
        fs.rmSync(dir, { recursive: true, force: true });
      }),
    15_000,
  );

  it.live("refuses with the exit code of a child that exits before reading its job", () =>
    Effect.gen(function* () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-capture-early-"));
      const uncaught: Array<unknown> = [];
      const record = (error: unknown) => uncaught.push(error);
      process.on("uncaughtException", record);
      process.on("unhandledRejection", record);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.off("uncaughtException", record);
          process.off("unhandledRejection", record);
          fs.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const capture = Effect.gen(function* () {
        const service = yield* CheckoutCapture;
        // A job far larger than a pipe buffer: the write cannot finish before the child exits.
        return yield* service.capture({
          checkout: `${dir}/${"x".repeat(8 << 20)}`,
          defaultBranch: null,
          maxFileBytes: 1,
          cutAt: new Date().toISOString(),
        });
      }).pipe(Effect.provide(CheckoutCapture.layerChild(["sh", "-c", "exit 3"])));
      for (let round = 0; round < 10; round++) {
        const refused = yield* Effect.flip(capture);
        expect(refused.message).toBe("The copy stopped (exit 3)");
      }
      // A late stream error would surface on a later turn of the event loop.
      yield* Effect.sleep("50 millis");
      expect(uncaught).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

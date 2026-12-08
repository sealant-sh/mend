import { CaptureChainsRepo } from "@mend/db";
import { ProjectId, WorktreeId } from "@mend/domain";
import { BlobStore } from "@mend/store";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { CaptureChannel, resolveCaptureUploadPolicy } from "../src/capture-channel.ts";
import {
  HOME_UPLINK_PART_SIZE_BYTES,
  MULTIPART_PART_SIZE_BYTES,
} from "../src/capture-channel/policy.ts";
import { makeCaptureWorld } from "./capture-world.ts";

describe("Home-uplink bulk capture policy (ADR 0030 §5.A, SLNT-1588)", () => {
  it("resolves home-uplink policy defaults and env overrides", () => {
    const defaults = resolveCaptureUploadPolicy({});
    expect(defaults.homeUplinkPartSizeBytes).toBe(HOME_UPLINK_PART_SIZE_BYTES);
    expect(defaults.homeUplinkSmallFastLaneBytes).toBe(8 * 1024 * 1024);
    expect(defaults.homeUplinkPaceBytesPerSecond).toBe(4 * 1024 * 1024);
    expect(defaults.homeUplinkPaceMaxDelayMs).toBe(2_000);

    const custom = resolveCaptureUploadPolicy({
      MEND_HOME_UPLINK_FAST_LANE_BYTES: "4194304",
      MEND_HOME_UPLINK_PACE_BYTES_PER_SEC: "1048576",
      MEND_HOME_UPLINK_PACE_MAX_DELAY_MS: "500",
    });
    expect(custom.homeUplinkSmallFastLaneBytes).toBe(4_194_304);
    expect(custom.homeUplinkPaceBytesPerSecond).toBe(1_048_576);
    expect(custom.homeUplinkPaceMaxDelayMs).toBe(500);
  });

  it("paces non-final bulk batches while keeping subsequent small captures and final flushes unthrottled", async () => {
    const world = makeCaptureWorld({
      policy: {
        multipartThresholdBytes: 100,
        partSizeBytes: 100,
        homeUplinkPartSizeBytes: 40,
        homeUplinkSmallFastLaneBytes: 150,
        homeUplinkPaceBytesPerSecond: 1_000,
        homeUplinkPaceMaxDelayMs: 60,
      },
    });
    const worktreeId = WorktreeId.make("wt_home_uplink_1");
    const projectId = ProjectId.make("proj_home_uplink_1");

    const run = Effect.gen(function* () {
      const chains = yield* CaptureChainsRepo;
      yield* chains.init(worktreeId);
      const channel = yield* CaptureChannel;
      const homeApi = channel.apiFor({
        worktreeId,
        projectId,
        executorId: "sess_pc",
        launchId: "launch_pc_1",
        footprintBytes: 0,
        uplinkPolicy: "home-uplink",
      });

      const plan = yield* homeApi.planGet({ worktree_id: worktreeId });
      const smallKey1 = `captures/${worktreeId}/${plan.epoch}/packs/${"a".repeat(64)}`;
      const bulkKey = `captures/${worktreeId}/${plan.epoch}/packs/${"b".repeat(64)}`;
      const smallKeyAfterBulk = `captures/${worktreeId}/${plan.epoch}/packs/${"e".repeat(64)}`;
      const finalKey = `captures/${worktreeId}/${plan.epoch}/packs/${"c".repeat(64)}`;

      // 1. Small capture within fast lane: 0 ms pacing.
      const t0 = Date.now();
      const smallRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [smallKey1],
        sizes: { [smallKey1]: 80 },
      });
      expect(Object.keys(smallRes.urls)).toEqual([smallKey1]);
      expect(Date.now() - t0).toBeLessThan(40);

      // 2. Non-final bulk batch past fast lane: uses homeUplinkPartSizeBytes (40) AND paces (~60ms) without returning 413!
      const t1 = Date.now();
      const bulkRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [bulkKey],
        sizes: { [bulkKey]: 240 },
      });
      expect(bulkRes.multipart?.[bulkKey]?.part_size).toBe(40);
      expect(bulkRes.multipart?.[bulkKey]?.part_urls.length).toBe(6);
      expect(Date.now() - t1).toBeGreaterThanOrEqual(45);

      // 3. Subsequent small capture (`<= fast lane`) immediately after bulk: MUST bypass pacing (0 ms)!
      const t2 = Date.now();
      const smallAfterBulkRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [smallKeyAfterBulk],
        sizes: { [smallKeyAfterBulk]: 80 },
      });
      expect(Object.keys(smallAfterBulkRes.urls)).toEqual([smallKeyAfterBulk]);
      expect(Date.now() - t2).toBeLessThan(40);

      // 4. Final flush (`flush: "final"`) during bulk: completely bypasses pacing (0 ms)!
      const t3 = Date.now();
      const finalRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [finalKey],
        sizes: { [finalKey]: 240 },
        flush: "final",
      });
      expect(finalRes.multipart?.[finalKey]?.part_size).toBe(40);
      expect(Date.now() - t3).toBeLessThan(40);
    }).pipe(Effect.provide(world.layer));

    await Effect.runPromise(run);
  });

  it("completes a 64 MiB paired-PC multipart upload with 5 MiB parts and a 4 MiB short last part", async () => {
    const OBJECT_SIZE_BYTES = 64 * 1024 * 1024; // 12 * 5 MiB + 1 * 4 MiB = 13 parts
    const EXPECTED_PARTS = Math.ceil(OBJECT_SIZE_BYTES / HOME_UPLINK_PART_SIZE_BYTES);
    expect(EXPECTED_PARTS).toBe(13);

    const storedSizes = new Map<string, number>();
    const presignedPartSizes: Array<number | undefined> = [];
    const completedParts: Array<{ readonly partNumber: number; readonly etag: string }> = [];

    const mockBlobsLayer = Layer.mock(BlobStore, {
      identity: "home-uplink-64m-test",
      bindsBytes: Effect.succeed(false),
      head: (key) => {
        const size = storedSizes.get(key);
        return Effect.succeed(size === undefined ? null : { size, etag: '"etag-64m"' });
      },
      createMultipart: () => Effect.succeed({ kind: "created" as const, uploadId: "upload_64m" }),
      presignPart: (_key, uploadId, partNumber, _ttl, contentLength) => {
        presignedPartSizes.push(contentLength);
        return Effect.succeed(`https://bucket.test/${uploadId}/part-${partNumber}`);
      },
      completeMultipart: (key, _uploadId, parts) => {
        completedParts.push(...parts);
        storedSizes.set(key, OBJECT_SIZE_BYTES);
        return Effect.succeed({ written: true as const });
      },
      abortMultipart: () => Effect.void,
      remove: () => Effect.void,
    });

    const world = makeCaptureWorld({
      blobs: () => mockBlobsLayer,
      policy: {
        multipartThresholdBytes: MULTIPART_PART_SIZE_BYTES,
        partSizeBytes: MULTIPART_PART_SIZE_BYTES, // 16 MiB standard vs 5 MiB home-uplink
        homeUplinkPartSizeBytes: HOME_UPLINK_PART_SIZE_BYTES,
        homeUplinkPaceMaxDelayMs: 0,
      },
    });
    const worktreeId = WorktreeId.make("wt_home_uplink_64m");
    const projectId = ProjectId.make("proj_home_uplink_64m");

    await Effect.runPromise(
      Effect.gen(function* () {
        const chains = yield* CaptureChainsRepo;
        yield* chains.init(worktreeId);
        const channel = yield* CaptureChannel;
        const homeApi = channel.apiFor({
          worktreeId,
          projectId,
          executorId: "sess_pc_64m",
          launchId: "launch_pc_64m",
          footprintBytes: 0,
          uplinkPolicy: "home-uplink",
        });

        const plan = yield* homeApi.planGet({ worktree_id: worktreeId });
        const key = `captures/${worktreeId}/${plan.epoch}/packs/${"f".repeat(64)}`;

        const urlsRes = yield* homeApi.uploadUrls({
          worktree_id: worktreeId,
          epoch: plan.epoch,
          keys: [key],
          sizes: { [key]: OBJECT_SIZE_BYTES },
          flush: "final",
        });

        const mp = urlsRes.multipart?.[key];
        expect(mp).toBeDefined();
        expect(mp?.part_size).toBe(HOME_UPLINK_PART_SIZE_BYTES);
        expect(mp?.part_urls.length).toBe(EXPECTED_PARTS);
        // 12 parts of 5 MiB + 1 final short part of 4 MiB.
        expect(presignedPartSizes.slice(0, 12)).toEqual(
          Array.from({ length: 12 }, () => HOME_UPLINK_PART_SIZE_BYTES),
        );
        expect(presignedPartSizes[12]).toBe(4 * 1024 * 1024);

        const completeRes = yield* homeApi.uploadComplete({
          worktree_id: worktreeId,
          epoch: plan.epoch,
          key,
          upload_id: mp!.upload_id,
          parts: Array.from({ length: EXPECTED_PARTS }, (_, index) => ({
            part_number: index + 1,
            etag: `"etag-part-${index + 1}"`,
          })),
        });
        expect(completeRes.size).toBe(OBJECT_SIZE_BYTES);
        expect(completedParts.length).toBe(EXPECTED_PARTS);
      }).pipe(Effect.provide(world.layer)),
    );
  });

  it("keeps standard server policy unpaced with standard partSizeBytes", async () => {
    const world = makeCaptureWorld({
      policy: {
        multipartThresholdBytes: 100,
        partSizeBytes: 100,
        homeUplinkPartSizeBytes: 40,
        homeUplinkSmallFastLaneBytes: 50,
        homeUplinkPaceBytesPerSecond: 1_000,
        homeUplinkPaceMaxDelayMs: 200,
      },
    });
    const worktreeId = WorktreeId.make("wt_standard_1");
    const projectId = ProjectId.make("proj_standard_1");

    await Effect.runPromise(
      Effect.gen(function* () {
        const chains = yield* CaptureChainsRepo;
        yield* chains.init(worktreeId);
        const channel = yield* CaptureChannel;
        const stdApi = channel.apiFor({
          worktreeId,
          projectId,
          executorId: "sess_srv",
          launchId: "launch_srv_1",
          footprintBytes: 0,
          uplinkPolicy: "standard",
        });
        const plan = yield* stdApi.planGet({ worktree_id: worktreeId });
        const key = `captures/${worktreeId}/${plan.epoch}/packs/${"d".repeat(64)}`;
        const t0 = Date.now();
        const res = yield* stdApi.uploadUrls({
          worktree_id: worktreeId,
          epoch: plan.epoch,
          keys: [key],
          sizes: { [key]: 250 },
        });
        expect(Date.now() - t0).toBeLessThan(80);
        expect(res.multipart?.[key]?.part_size).toBe(100);
        expect(res.multipart?.[key]?.part_urls.length).toBe(3);
      }).pipe(Effect.provide(world.layer)),
    );
  });
});

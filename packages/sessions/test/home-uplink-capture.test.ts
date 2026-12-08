import { CaptureChainsRepo } from "@mend/db";
import { ProjectId, WorktreeId } from "@mend/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { CaptureChannel, resolveCaptureUploadPolicy } from "../src/capture-channel.ts";
import { HOME_UPLINK_PART_SIZE_BYTES } from "../src/capture-channel/policy.ts";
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

  it("uses smaller multipart part sizes for paired-node home uplinks while keeping small and final flushes unthrottled", async () => {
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
      const smallKey = `captures/${worktreeId}/${plan.epoch}/packs/${"a".repeat(64)}`;
      const bulkKey = `captures/${worktreeId}/${plan.epoch}/packs/${"b".repeat(64)}`;
      const finalKey = `captures/${worktreeId}/${plan.epoch}/packs/${"c".repeat(64)}`;

      // 1. Small capture within fast lane: 0 ms pacing.
      const t0 = Date.now();
      const smallRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [smallKey],
        sizes: { [smallKey]: 80 },
      });
      const smallMs = Date.now() - t0;
      expect(Object.keys(smallRes.urls)).toEqual([smallKey]);
      expect(smallMs).toBeLessThan(40);

      // 2. Non-final bulk batch past fast lane: uses homeUplinkPartSizeBytes (40) AND paces (~60ms) without returning 413!
      const t1 = Date.now();
      const bulkRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [bulkKey],
        sizes: { [bulkKey]: 240 },
      });
      const bulkMs = Date.now() - t1;
      expect(bulkRes.multipart?.[bulkKey]?.part_size).toBe(40);
      expect(bulkRes.multipart?.[bulkKey]?.part_urls.length).toBe(6);
      expect(bulkMs).toBeGreaterThanOrEqual(45);

      // 3. Final flush (`flush: "final"`): completely bypasses pacing (0 ms)!
      const t2 = Date.now();
      const finalRes = yield* homeApi.uploadUrls({
        worktree_id: worktreeId,
        epoch: plan.epoch,
        keys: [finalKey],
        sizes: { [finalKey]: 240 },
        flush: "final",
      });
      const finalMs = Date.now() - t2;
      expect(finalRes.multipart?.[finalKey]?.part_size).toBe(40);
      expect(finalMs).toBeLessThan(40);
    }).pipe(Effect.provide(world.layer));

    await Effect.runPromise(run);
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

import { CreateNodePairingRequest, SetComputePlacementRequest } from "@mend/api-contracts";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

const optionalDevice = input(
  Schema.Struct({
    deviceId: Schema.optionalKey(Schema.String),
  }),
);

/** Paired personal compute nodes (`mend node`, ADR 0030) and default compute placement. */
export const nodesRouter = router({
  list: procedure.query(({ ctx }) => run(ctx, (api) => api.nodes.list())),
  get: procedure
    .input(input(Schema.Struct({ nodeId: Schema.String })))
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.nodes.get({ params: { nodeId: i.nodeId } })),
    ),
  createPairing: procedure
    .input(input(CreateNodePairingRequest))
    .mutation(({ ctx, input: i }) => run(ctx, (api) => api.nodes.createPairing({ payload: i }))),
  revoke: procedure
    .input(input(Schema.Struct({ nodeId: Schema.String })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.nodes.revoke({ params: { nodeId: i.nodeId } })),
    ),
  getPlacement: procedure.input(optionalDevice).query(({ ctx, input: i }) =>
    run(ctx, (api) =>
      api.nodes.getPlacement({
        query: i.deviceId === undefined ? {} : { deviceId: i.deviceId },
      }),
    ),
  ),
  setPlacement: procedure
    .input(input(SetComputePlacementRequest))
    .mutation(({ ctx, input: i }) => run(ctx, (api) => api.nodes.setPlacement({ payload: i }))),
  clearPlacement: procedure.input(optionalDevice).mutation(({ ctx, input: i }) =>
    run(ctx, (api) =>
      api.nodes.clearPlacement({
        query: i.deviceId === undefined ? {} : { deviceId: i.deviceId },
      }),
    ),
  ),
});

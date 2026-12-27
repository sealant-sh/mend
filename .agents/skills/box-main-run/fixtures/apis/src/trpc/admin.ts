import { initTRPC } from "@trpc/server";
import { z } from "zod";

import { approveRefund, waitingRefunds } from "../db/refunds.ts";

const t = initTRPC.context<{ staffId: string }>().create();

/** The support staff's router, served at /trpc behind their session cookie. */
export const adminRouter = t.router({
  refunds: t.router({
    waiting: t.procedure.query(() => waitingRefunds()),
    approve: t.procedure
      .input(z.object({ refundId: z.string().uuid(), note: z.string().max(500).optional() }))
      .mutation(({ input, ctx }) => approveRefund(input.refundId, ctx.staffId, input.note)),
  }),
});

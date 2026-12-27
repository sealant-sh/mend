import { eq, sql } from "drizzle-orm";

import { db } from "./client.ts";
import { refunds } from "./schema.ts";

export const refundsByOrder = (orderId: string) =>
  db.select().from(refunds).where(eq(refunds.orderId, orderId));

export const refundById = async (id: string) => {
  const [refund] = await db.select().from(refunds).where(eq(refunds.id, id));
  return refund;
};

export const insertRefund = async (orderId: string, amount: number, reason?: string) => {
  const [refund] = await db
    .insert(refunds)
    .values({ id: crypto.randomUUID(), orderId, amount, reason, status: "requested" })
    .returning();
  return refund;
};

export const refundableAmount = async (orderId: string): Promise<number> => {
  const { rows } = await db.execute(sql`
    SELECT o.total - coalesce(sum(r.amount), 0) AS left
      FROM orders o LEFT JOIN refunds r ON r.order_id = o.id
     WHERE o.id = ${orderId}
     GROUP BY o.total`);
  return Number(rows[0]?.["left"] ?? 0);
};

export const waitingRefunds = () =>
  db.select().from(refunds).where(eq(refunds.status, "requested"));

export const approveRefund = (id: string, staffId: string, note?: string) =>
  db.execute(sql`
    UPDATE refunds SET status = 'approved', approved_by = ${staffId}, reason = coalesce(${note ?? null}, reason)
     WHERE id = ${id} AND status = 'requested'`);

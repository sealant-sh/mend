import { desc, eq } from "drizzle-orm";

import { db } from "./client.ts";
import { orders } from "./schema.ts";

export const ordersOf = (customerId: string, limit: number) =>
  db
    .select()
    .from(orders)
    .where(eq(orders.customerId, customerId))
    .orderBy(desc(orders.placedAt))
    .limit(limit);

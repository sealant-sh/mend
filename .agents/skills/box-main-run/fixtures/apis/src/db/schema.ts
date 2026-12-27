import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey(),
    customerId: uuid("customer_id").notNull(),
    total: integer("total").notNull(),
    placedAt: timestamp("placed_at").notNull(),
  },
  (table) => [index("orders_customer_id_idx").on(table.customerId)],
);

// order_id has no index.
export const refunds = pgTable("refunds", {
  id: uuid("id").primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  amount: integer("amount").notNull(),
  reason: text("reason"),
  status: text("status").notNull(),
  approvedBy: uuid("approved_by"),
});

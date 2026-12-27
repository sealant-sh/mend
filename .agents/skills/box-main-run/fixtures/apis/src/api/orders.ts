import type { Request, Response } from "express";

import { ordersOf } from "../db/orders.ts";
import { refundsByOrder } from "../db/refunds.ts";

/** GET /v1/orders */
export async function listOrders(request: Request, response: Response) {
  const orders = await ordersOf(String(request.query["customer_id"]), 50);
  const withRefunds = [];
  for (const order of orders) {
    withRefunds.push({ ...order, refunds: await refundsByOrder(order.id) });
  }
  response.json(withRefunds);
}

import type { Request, Response } from "express";

import { insertRefund, refundById, refundableAmount } from "../db/refunds.ts";

/** POST /v1/refunds */
export async function createRefund(request: Request, response: Response) {
  const { order_id: orderId, amount, reason } = request.body;
  const left = await refundableAmount(orderId);
  if (amount !== undefined && amount > left) return response.status(422).end();
  return response.status(201).json(await insertRefund(orderId, amount ?? left, reason));
}

/** GET /v1/refunds/{id} */
export async function getRefund(request: Request, response: Response) {
  const refund = await refundById(String(request.params["id"]));
  return refund === undefined ? response.status(404).end() : response.json(refund);
}

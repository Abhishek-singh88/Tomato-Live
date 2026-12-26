import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { withTransaction } from "../lib/db.js";
import { Errors } from "../lib/errors.js";
import { redis, REDIS_KEYS } from "../lib/redis.js";
import { verifyWebhookSignature } from "../modules/payments/webhook.js";

const paymentWebhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative().optional(),
  }),
});

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/payments/webhook",
    {
      schema: {
        tags: ["payments"],
        summary: "Process signed payment provider webhook idempotently",
        body: paymentWebhookBodySchema,
      },
    },
    async (request, reply) => {
      const sigHeader =
        typeof request.headers["x-signature"] === "string"
          ? request.headers["x-signature"]
          : undefined;
      const rawBody =
        request.rawBody ?? Buffer.from(JSON.stringify(request.body), "utf8");

      const verification = verifyWebhookSignature(sigHeader, rawBody);
      if (!verification.valid) {
        throw Errors.unauthorized(
          verification.message ?? "Invalid webhook signature",
          verification.code ?? "INVALID_SIGNATURE"
        );
      }

      const event = request.body;
      const orderId = event.data.order_id;

      const outcome = await withTransaction(async (client) => {
        // Ensure order exists
        const orderRes = await client.query<{
          id: string;
          status: string;
          payment_status: string;
        }>("SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE", [
          orderId,
        ]);
        if (orderRes.rowCount === 0) {
          throw Errors.notFound("Order not found", "ORDER_NOT_FOUND");
        }
        const order = orderRes.rows[0];

        // Idempotency check using payment_events primary key (event.id)
        const insertRes = await client.query<{ id: string }>(
          `INSERT INTO payment_events (id, event_type, order_id, amount, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            event.id,
            event.type,
            orderId,
            event.data.amount ?? null,
            JSON.stringify(event),
          ]
        );

        if (insertRes.rowCount === 0) {
          return {
            duplicate: true,
            orderStatus: order.status,
            paymentStatus: order.payment_status,
          };
        }

        let nextPaymentStatus = order.payment_status;
        if (event.type === "payment.succeeded") {
          nextPaymentStatus = "SUCCEEDED";
        } else if (
          event.type === "payment.failed" &&
          order.payment_status !== "SUCCEEDED"
        ) {
          nextPaymentStatus = "FAILED";
        }

        await client.query(
          `UPDATE orders
           SET payment_status = $1, updated_at = NOW()
           WHERE id = $2`,
          [nextPaymentStatus, orderId]
        );

        return {
          duplicate: false,
          orderStatus: order.status,
          paymentStatus: nextPaymentStatus,
        };
      });

      if (!outcome.duplicate) {
        await redis
          .publish(
            REDIS_KEYS.orderTrackChannel(orderId),
            JSON.stringify({
              type: "payment",
              order_id: orderId,
              payment_status: outcome.paymentStatus,
              status: outcome.orderStatus,
              timestamp: new Date().toISOString(),
            })
          )
          .catch(() => {});
      }

      return reply.status(200).send({
        received: true,
        duplicate: outcome.duplicate,
        order_id: orderId,
        payment_status: outcome.paymentStatus,
      });
    }
  );
};

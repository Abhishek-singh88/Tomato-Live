import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { Errors } from "../lib/errors.js";
import { authenticate, requireRoles } from "../middleware/auth.js";
import {
  createOrder,
  getOrderById,
  transitionOrderStatus,
} from "../modules/orders/service.js";

const orderItemSchema = z.object({
  name: z.string().min(1),
  quantity: z.number().int().positive(),
  price: z.number().nonnegative(),
});

const createOrderBodySchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).optional(),
  total: z.number().nonnegative().optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

const orderParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusBodySchema = z.object({
  status: z.enum([
    "PLACED",
    "ACCEPTED",
    "READY",
    "PICKED_UP",
    "DELIVERED",
    "CANCELLED",
  ]),
  reason: z.string().max(300).optional(),
});

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/orders",
    {
      preHandler: [requireRoles("customer", "admin")],
      schema: {
        tags: ["orders"],
        summary: "Create an order (requires Idempotency-Key header)",
        security: [{ bearerAuth: [] }],
        body: createOrderBodySchema,
      },
    },
    async (request, reply) => {
      const rawKey = request.headers["idempotency-key"];
      const idempotencyKey =
        typeof rawKey === "string" ? rawKey.trim() : "";

      if (!idempotencyKey) {
        throw Errors.badRequest(
          "Idempotency-Key header is required",
          undefined,
          "MISSING_IDEMPOTENCY_KEY"
        );
      }

      if (idempotencyKey.length > 255) {
        throw Errors.badRequest(
          "Idempotency-Key header must be 255 characters or fewer",
          undefined,
          "INVALID_IDEMPOTENCY_KEY"
        );
      }

      const { order, replayed } = await createOrder(
        request.user!,
        idempotencyKey,
        request.body
      );

      if (replayed) {
        reply.header("X-Idempotent-Replay", "true");
        return reply.status(200).send(order);
      }
      return reply.status(201).send(order);
    }
  );

  app.get(
    "/api/orders/:id",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["orders"],
        summary: "Get order details and status timeline",
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
      },
    },
    async (request) => {
      return getOrderById(request.params.id, request.user!);
    }
  );

  app.post(
    "/api/orders/:id/status",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["orders"],
        summary: "Transition an order status using state machine rules",
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
        body: updateStatusBodySchema,
      },
    },
    async (request) => {
      return transitionOrderStatus(
        request.params.id,
        request.body.status,
        request.user!,
        request.body.reason
      );
    }
  );
};

import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { query } from "../lib/db.js";
import { Errors } from "../lib/errors.js";
import { authenticate } from "../middleware/auth.js";
import {
  estimateEtaSeconds,
  haversineMeters,
} from "../modules/locations/geo.js";
import { getRiderLocation } from "../modules/locations/service.js";
import { formatSseEvent, trackingHub } from "../modules/tracking/hub.js";

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/orders/:id/track",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["tracking"],
        summary: "Subscribe to live order status, rider location, and ETA (SSE)",
        security: [{ bearerAuth: [] }],
        params: trackParamsSchema,
      },
    },
    async (request, reply) => {
      const orderId = request.params.id;
      const user = request.user!;

      const orderRes = await query<{
        id: string;
        customer_id: string;
        restaurant_id: string;
        assigned_rider_id: string | null;
        status: string;
        payment_status: string;
        dropoff_lat: number;
        dropoff_lng: number;
        rest_lat: number;
        rest_lng: number;
        updated_at: Date;
      }>(
        `SELECT o.id, o.customer_id, o.restaurant_id, o.assigned_rider_id,
                o.status, o.payment_status, o.dropoff_lat, o.dropoff_lng,
                r.lat AS rest_lat, r.lng AS rest_lng, o.updated_at
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId]
      );

      if (orderRes.rowCount === 0) {
        throw Errors.notFound("Order not found", "ORDER_NOT_FOUND");
      }

      const order = orderRes.rows[0];

      const isAdmin = user.role === "admin";
      const isOwner = user.role === "customer" && order.customer_id === user.sub;
      const isRestaurant =
        user.role === "restaurant" && order.restaurant_id === user.actorId;
      const isRider =
        user.role === "rider" &&
        Boolean(order.assigned_rider_id && order.assigned_rider_id === user.actorId);

      if (!isAdmin && !isOwner && !isRestaurant && !isRider) {
        throw Errors.forbidden("You do not have access to track this order");
      }

      // Compute initial rider location and ETA snapshot
      let riderLocation: { lat: number; lng: number; online: boolean } | null = null;
      let distanceMeters: number | null = null;
      let etaSeconds: number | null = null;

      if (order.assigned_rider_id) {
        riderLocation = await getRiderLocation(order.assigned_rider_id);
        if (riderLocation) {
          if (order.status === "PICKED_UP") {
            distanceMeters = Math.round(
              haversineMeters(
                riderLocation.lat,
                riderLocation.lng,
                Number(order.dropoff_lat),
                Number(order.dropoff_lng)
              )
            );
            etaSeconds = estimateEtaSeconds(distanceMeters, {
              includePickupBuffer: false,
            });
          } else if (order.status !== "DELIVERED" && order.status !== "CANCELLED") {
            const toRest = haversineMeters(
              riderLocation.lat,
              riderLocation.lng,
              Number(order.rest_lat),
              Number(order.rest_lng)
            );
            const restToDrop = haversineMeters(
              Number(order.rest_lat),
              Number(order.rest_lng),
              Number(order.dropoff_lat),
              Number(order.dropoff_lng)
            );
            distanceMeters = Math.round(toRest + restToDrop);
            etaSeconds = estimateEtaSeconds(distanceMeters, {
              includePickupBuffer: true,
            });
          }
        }
      }

      // Switch to raw SSE streaming response
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });

      const writeSafe = (chunk: string) => {
        if (!reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      };

      writeSafe(
        formatSseEvent("snapshot", {
          type: "snapshot",
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          assigned_rider_id: order.assigned_rider_id,
          rider_location: riderLocation,
          distance_meters: distanceMeters,
          eta_seconds: etaSeconds,
          timestamp: new Date().toISOString(),
        })
      );

      const unsubscribe = await trackingHub.subscribe(orderId, (rawMessage) => {
        try {
          const parsed = JSON.parse(rawMessage) as { type?: string };
          writeSafe(formatSseEvent(parsed.type || "update", parsed));
        } catch {
          writeSafe(formatSseEvent("update", { raw: rawMessage }));
        }
      });

      const heartbeat = setInterval(() => {
        writeSafe(": ping\n\n");
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        void unsubscribe();
      };

      request.raw.on("close", cleanup);
      request.raw.on("error", cleanup);
    }
  );
};

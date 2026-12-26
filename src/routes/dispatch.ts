import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { Errors } from "../lib/errors.js";
import { requireRoles } from "../middleware/auth.js";
import { enqueueDispatchOrder } from "../modules/dispatch/queue.js";
import {
  acceptDispatchOffer,
  getActiveOffersForRider,
} from "../modules/dispatch/service.js";

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const acceptOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/riders/:id/offers",
    {
      preHandler: [requireRoles("rider", "admin")],
      schema: {
        tags: ["dispatch"],
        summary: "List active pending dispatch offers for a rider",
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
      },
    },
    async (request, reply) => {
      const riderId = request.params.id;
      const user = request.user!;

      if (user.role === "rider" && user.actorId !== riderId) {
        throw Errors.forbidden("Riders can only view their own offers");
      }

      const offers = await getActiveOffersForRider(riderId);
      return reply.send({ offers });
    }
  );

  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    {
      preHandler: [requireRoles("rider", "admin")],
      schema: {
        tags: ["dispatch"],
        summary: "Atomically accept a dispatch offer",
        security: [{ bearerAuth: [] }],
        params: acceptOfferParamsSchema,
      },
    },
    async (request, reply) => {
      const { id: riderId, offerId } = request.params;
      const user = request.user!;

      if (user.role === "rider" && user.actorId !== riderId) {
        throw Errors.forbidden("Riders can only accept their own offers");
      }

      const result = await acceptDispatchOffer(riderId, offerId, async (orderId) => {
        await enqueueDispatchOrder(orderId, { delayMs: 0 });
      });

      return reply.status(200).send(result);
    }
  );
};

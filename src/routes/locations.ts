import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { Errors } from "../lib/errors.js";
import { requireRoles } from "../middleware/auth.js";
import { recordRiderLocation } from "../modules/locations/service.js";

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const locationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/riders/:id/location",
    {
      preHandler: [requireRoles("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "Ingest rider GPS ping (expected every ~5 seconds)",
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        body: locationBodySchema,
      },
    },
    async (request, reply) => {
      const riderId = request.params.id;
      const user = request.user!;

      if (user.role === "rider" && user.actorId !== riderId) {
        throw Errors.forbidden("Riders can only update their own location");
      }

      const snapshot = await recordRiderLocation(
        riderId,
        request.body.lat,
        request.body.lng
      );

      return reply.status(200).send({
        rider_id: snapshot.riderId,
        lat: snapshot.lat,
        lng: snapshot.lng,
        online: snapshot.online,
        updated_at: snapshot.updatedAt,
      });
    }
  );
};

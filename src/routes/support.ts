import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireRoles } from "../middleware/auth.js";
import { askSupport } from "../modules/support/service.js";

const supportAskBodySchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().min(1).max(1000),
});

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/support/ask",
    {
      preHandler: [requireRoles("customer", "admin")],
      schema: {
        tags: ["support"],
        summary: "Answer order questions from real data and classify delay reason",
        security: [{ bearerAuth: [] }],
        body: supportAskBodySchema,
      },
    },
    async (request, reply) => {
      const result = await askSupport(
        request.user!,
        request.body.question,
        request.body.order_id
      );
      return reply.status(200).send(result);
    }
  );
};

import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { env } from "./config/env.js";
import { checkDbHealth } from "./lib/db.js";
import { errorHandler, formatError } from "./lib/errors.js";
import { checkRedisHealth } from "./lib/redis.js";
import { rateLimitHook } from "./middleware/rateLimit.js";
import { authRoutes } from "./routes/auth.js";
import { dispatchRoutes } from "./routes/dispatch.js";
import { evalRoutes } from "./routes/eval.js";
import { locationRoutes } from "./routes/locations.js";
import { orderRoutes } from "./routes/orders.js";
import { paymentRoutes } from "./routes/payments.js";
import { supportRoutes } from "./routes/support.js";
import { trackingRoutes } from "./routes/tracking.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.NODE_ENV === "test"
        ? false
        : {
            level: env.NODE_ENV === "production" ? "info" : "debug",
          },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Preserve raw body for HMAC webhook signature verification
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (req, body: Buffer, done) => {
      req.rawBody = body;
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body.toString("utf8")));
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  app.addHook("onRequest", rateLimitHook);

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Tomato Live API",
        description:
          "Order dispatch and live tracking backend for Tomato Live.",
        version: "1.0.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: false,
    },
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((_req, reply) => {
    reply
      .status(404)
      .send(formatError("NOT_FOUND", "Route not found"));
  });

  app.get(
    "/",
    {
      schema: {
        tags: ["system"],
        summary: "API landing endpoint",
      },
    },
    async () => {
      return {
        service: "Tomato Live API",
        version: "1.0.0",
        status: "ok",
        docs: "/docs",
        openapi_json: "/docs/json",
        health: "/health",
        endpoints: {
          auth: "/api/auth/register, /api/auth/login, /api/auth/me",
          eval: "/api/eval/actors",
          orders: "/api/orders, /api/orders/:id, /api/orders/:id/status",
          payments: "/api/payments/webhook",
          locations: "/api/riders/:id/location",
          dispatch: "/api/riders/:id/offers, /api/riders/:id/offers/:offerId/accept",
          tracking: "/api/orders/:id/track (SSE)",
          support: "/api/support/ask",
        },
      };
    }
  );

  app.get(
    "/health",
    {
      schema: {
        tags: ["system"],
        summary: "Service health check",
      },
    },
    async (_request, reply) => {
      const [dbOk, redisOk] = await Promise.all([
        checkDbHealth(),
        checkRedisHealth(),
      ]);
      const ok = dbOk && redisOk;
      return reply.status(ok ? 200 : 503).send({
        status: ok ? "ok" : "degraded",
        services: {
          postgres: dbOk ? "up" : "down",
          redis: redisOk ? "up" : "down",
        },
        timestamp: new Date().toISOString(),
      });
    }
  );

  await app.register(authRoutes);
  await app.register(dispatchRoutes);
  await app.register(evalRoutes);
  await app.register(locationRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(trackingRoutes);

  return app;
}

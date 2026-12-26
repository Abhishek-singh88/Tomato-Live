import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hashPassword, signToken, verifyPassword } from "../lib/auth.js";
import { query, withTransaction } from "../lib/db.js";
import { Errors } from "../lib/errors.js";
import { authenticate } from "../middleware/auth.js";

const registerBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(["customer", "restaurant", "rider", "admin"]),
  capacity: z.number().int().min(1).max(10).optional().default(2),
  lat: z.number().min(-90).max(90).optional().default(12.9716),
  lng: z.number().min(-180).max(180).optional().default(77.5946),
});

const loginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Register a user account",
        body: registerBodySchema,
      },
    },
    async (request, reply) => {
      const body = request.body;
      const email = body.email.toLowerCase();

      const existing = await query("SELECT id FROM users WHERE email = $1", [
        email,
      ]);
      if (existing.rowCount && existing.rowCount > 0) {
        throw Errors.conflict("Email is already registered", undefined, "EMAIL_EXISTS");
      }

      const passwordHash = await hashPassword(body.password);

      const created = await withTransaction(async (client) => {
        const userRes = await client.query<{
          id: string;
          email: string;
          role: "customer" | "restaurant" | "rider" | "admin";
          name: string;
        }>(
          `INSERT INTO users (email, password_hash, role, name)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email, role, name`,
          [email, passwordHash, body.role, body.name]
        );
        const user = userRes.rows[0];

        let actorId: string | undefined;

        if (body.role === "rider") {
          const riderRes = await client.query<{ id: string }>(
            `INSERT INTO riders (user_id, name, capacity, is_online, last_lat, last_lng, last_seen_at)
             VALUES ($1, $2, $3, FALSE, $4, $5, NULL)
             RETURNING id`,
            [user.id, body.name, body.capacity, body.lat, body.lng]
          );
          actorId = riderRes.rows[0].id;
        } else if (body.role === "restaurant") {
          const restRes = await client.query<{ id: string }>(
            `INSERT INTO restaurants (owner_user_id, name, lat, lng)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [user.id, body.name, body.lat, body.lng]
          );
          actorId = restRes.rows[0].id;
        }

        return { user, actorId };
      });

      const token = signToken({
        sub: created.user.id,
        role: created.user.role,
        actorId: created.actorId,
        email: created.user.email,
      });

      return reply.status(201).send({
        user: {
          id: created.user.id,
          email: created.user.email,
          name: created.user.name,
          role: created.user.role,
          actor_id: created.actorId ?? null,
        },
        token,
      });
    }
  );

  app.post(
    "/api/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Sign in and obtain a JWT",
        body: loginBodySchema,
      },
    },
    async (request, reply) => {
      const email = request.body.email.toLowerCase();
      const userRes = await query<{
        id: string;
        email: string;
        password_hash: string;
        role: "customer" | "restaurant" | "rider" | "admin";
        name: string;
      }>(
        `SELECT id, email, password_hash, role, name
         FROM users
         WHERE email = $1`,
        [email]
      );

      if (userRes.rowCount === 0) {
        throw Errors.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
      }

      const user = userRes.rows[0];
      const valid = await verifyPassword(request.body.password, user.password_hash);
      if (!valid) {
        throw Errors.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
      }

      let actorId: string | undefined;
      if (user.role === "rider") {
        const riderRes = await query<{ id: string }>(
          "SELECT id FROM riders WHERE user_id = $1 LIMIT 1",
          [user.id]
        );
        actorId = riderRes.rows[0]?.id;
      } else if (user.role === "restaurant") {
        const restRes = await query<{ id: string }>(
          "SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1",
          [user.id]
        );
        actorId = restRes.rows[0]?.id;
      }

      const token = signToken({
        sub: user.id,
        role: user.role,
        actorId,
        email: user.email,
      });

      return reply.send({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          actor_id: actorId ?? null,
        },
        token,
      });
    }
  );

  app.get(
    "/api/auth/me",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["auth"],
        summary: "Inspect current authenticated identity",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return {
        id: request.user!.sub,
        role: request.user!.role,
        actor_id: request.user!.actorId ?? null,
        email: request.user!.email ?? null,
      };
    }
  );
};

import crypto from "node:crypto";
import { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { env } from "../config/env.js";
import { hashPassword, signToken } from "../lib/auth.js";
import { withTransaction } from "../lib/db.js";
import { Errors } from "../lib/errors.js";
import { redis, REDIS_KEYS } from "../lib/redis.js";

const evalActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).optional().default(2),
});

function jitterCoord(base: number, maxDelta = 0.004): number {
  return Number((base + (Math.random() * 2 - 1) * maxDelta).toFixed(6));
}

export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/eval/actors",
    {
      schema: {
        tags: ["eval"],
        summary: "Seed evaluation riders, restaurants, and customers",
        body: evalActorsBodySchema,
      },
    },
    async (request, reply) => {
      if (!env.ENABLE_EVAL_ACTORS) {
        throw Errors.notFound("Route not found");
      }

      const { riders, restaurants, customers, near, rider_capacity } = request.body;
      const runTag = crypto.randomBytes(6).toString("hex");
      const defaultPassHash = await hashPassword(`eval_${runTag}`);

      const riderLocations: Array<{ id: string; lat: number; lng: number }> = [];

      const result = await withTransaction(async (client) => {
        const createdRiders: Array<{ id: string; token: string; capacity: number }> = [];
        const createdRestaurants: Array<{ id: string; token: string }> = [];
        const createdCustomers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < riders; i++) {
          const email = `eval-rider-${runTag}-${i}@tomato.local`;
          const name = `Eval Rider ${i + 1}`;
          const lat = jitterCoord(near.lat);
          const lng = jitterCoord(near.lng);

          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role, name)
             VALUES ($1, $2, 'rider', $3)
             RETURNING id`,
            [email, defaultPassHash, name]
          );
          const userId = userRes.rows[0].id;

          const riderRes = await client.query<{ id: string; capacity: number }>(
            `INSERT INTO riders (user_id, name, capacity, active_orders_count, is_online, last_lat, last_lng, last_seen_at)
             VALUES ($1, $2, $3, 0, TRUE, $4, $5, NOW())
             RETURNING id, capacity`,
            [userId, name, rider_capacity, lat, lng]
          );
          const rider = riderRes.rows[0];
          riderLocations.push({ id: rider.id, lat, lng });

          createdRiders.push({
            id: rider.id,
            capacity: rider.capacity,
            token: signToken({
              sub: userId,
              role: "rider",
              actorId: rider.id,
              email,
            }),
          });
        }

        for (let i = 0; i < restaurants; i++) {
          const email = `eval-restaurant-${runTag}-${i}@tomato.local`;
          const name = `Eval Restaurant ${i + 1}`;
          const lat = jitterCoord(near.lat, 0.002);
          const lng = jitterCoord(near.lng, 0.002);

          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role, name)
             VALUES ($1, $2, 'restaurant', $3)
             RETURNING id`,
            [email, defaultPassHash, name]
          );
          const userId = userRes.rows[0].id;

          const restRes = await client.query<{ id: string }>(
            `INSERT INTO restaurants (owner_user_id, name, lat, lng)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [userId, name, lat, lng]
          );
          const restaurantId = restRes.rows[0].id;

          createdRestaurants.push({
            id: restaurantId,
            token: signToken({
              sub: userId,
              role: "restaurant",
              actorId: restaurantId,
              email,
            }),
          });
        }

        for (let i = 0; i < customers; i++) {
          const email = `eval-customer-${runTag}-${i}@tomato.local`;
          const name = `Eval Customer ${i + 1}`;

          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role, name)
             VALUES ($1, $2, 'customer', $3)
             RETURNING id`,
            [email, defaultPassHash, name]
          );
          const customerId = userRes.rows[0].id;

          createdCustomers.push({
            id: customerId,
            token: signToken({
              sub: customerId,
              role: "customer",
              actorId: customerId,
              email,
            }),
          });
        }

        return {
          riders: createdRiders,
          restaurants: createdRestaurants,
          customers: createdCustomers,
        };
      });

      // Seed initial rider positions in Redis GEO + heartbeat TTL
      if (riderLocations.length > 0) {
        const pipeline = redis.pipeline();
        const nowSec = Math.floor(Date.now() / 1000);
        for (const loc of riderLocations) {
          pipeline.geoadd(REDIS_KEYS.ridersGeo, loc.lng, loc.lat, loc.id);
          pipeline.zadd(REDIS_KEYS.ridersSeen, nowSec, loc.id);
          pipeline.set(REDIS_KEYS.riderAlive(loc.id), "1", "EX", env.RIDER_OFFLINE_SECONDS);
        }
        await pipeline.exec().catch((err) => {
          request.log.warn({ err }, "Failed to seed rider locations in Redis");
        });
      }

      return reply.status(201).send(result);
    }
  );
};

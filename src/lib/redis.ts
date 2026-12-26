import { Redis } from "ioredis";
import { env } from "../config/env.js";

const redisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: true,
};

export const redis = new Redis(env.REDIS_URL, redisOptions);

export const redisSubscriber = new Redis(env.REDIS_URL, redisOptions);

if (env.NODE_ENV === "test") {
  redis.on("error", () => {});
  redisSubscriber.on("error", () => {});
} else {
  redis.on("error", (err) => {
    console.error("[redis] connection error:", err.message);
  });
  redisSubscriber.on("error", (err) => {
    console.error("[redis-subscriber] connection error:", err.message);
  });
}

export const REDIS_KEYS = {
  ridersGeo: "riders:geo",
  ridersSeen: "riders:seen",
  riderAlive: (riderId: string) => `rider:alive:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,
  orderTrackChannel: (orderId: string) => `order:${orderId}:track`,
};

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const pong = await redis.ping();
    return pong === "PONG";
  } catch {
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  await Promise.allSettled([redis.quit(), redisSubscriber.quit()]);
}

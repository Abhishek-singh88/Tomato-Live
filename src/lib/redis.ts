import { Redis } from "ioredis";
import { env } from "../config/env.js";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

export const redisSubscriber = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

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

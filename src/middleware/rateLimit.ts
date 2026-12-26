import { FastifyReply, FastifyRequest } from "fastify";
import { env } from "../config/env.js";
import { formatError } from "../lib/errors.js";
import { redis } from "../lib/redis.js";

const WINDOW_SECONDS = 60;

interface RateRule {
  bucket: string;
  limit: number;
}

interface MemoryEntry {
  count: number;
  resetAt: number;
}

const memoryCounters = new Map<string, MemoryEntry>();

function resolveRateRule(request: FastifyRequest): RateRule | null {
  const path = request.url.split("?")[0];

  // Never throttle health checks, docs, eval seeding, or signed server webhooks
  if (
    path === "/" ||
    path === "/health" ||
    path.startsWith("/docs") ||
    path === "/api/eval/actors" ||
    path === "/api/payments/webhook"
  ) {
    return null;
  }

  if (path === "/api/support/ask") {
    return { bucket: "support", limit: 30 };
  }

  if (path.endsWith("/location")) {
    return { bucket: "location", limit: 120 };
  }

  return { bucket: "api", limit: 300 };
}

function consumeMemory(key: string, limit: number): { count: number; ttlSec: number } {
  const now = Date.now();
  const existing = memoryCounters.get(key);
  if (!existing || existing.resetAt <= now) {
    const resetAt = now + WINDOW_SECONDS * 1000;
    memoryCounters.set(key, { count: 1, resetAt });
    return { count: 1, ttlSec: WINDOW_SECONDS };
  }
  existing.count += 1;
  return {
    count: existing.count,
    ttlSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
  };
}

export async function rateLimitHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  if (env.NODE_ENV === "test") return;

  const rule = resolveRateRule(request);
  if (!rule) return;

  const identity =
    request.user?.sub ||
    request.headers["x-forwarded-for"]?.toString().split(",")[0].trim() ||
    request.ip ||
    "anonymous";
  const key = `ratelimit:${rule.bucket}:${identity}`;

  let count: number;
  let ttlSec: number;

  try {
    if (redis.status === "wait") {
      await redis.connect();
    }
    const pipeline = redis.pipeline();
    pipeline.incr(key);
    pipeline.ttl(key);
    const res = await pipeline.exec();
    count = Number(res?.[0]?.[1] ?? 1);
    ttlSec = Number(res?.[1]?.[1] ?? -1);
    if (ttlSec < 0) {
      await redis.expire(key, WINDOW_SECONDS);
      ttlSec = WINDOW_SECONDS;
    }
  } catch {
    const fallback = consumeMemory(key, rule.limit);
    count = fallback.count;
    ttlSec = fallback.ttlSec;
  }

  const remaining = Math.max(0, rule.limit - count);
  const resetUnix = Math.floor(Date.now() / 1000) + ttlSec;

  reply.header("X-RateLimit-Limit", String(rule.limit));
  reply.header("X-RateLimit-Remaining", String(remaining));
  reply.header("X-RateLimit-Reset", String(resetUnix));

  if (count > rule.limit) {
    return reply
      .status(429)
      .header("Retry-After", String(ttlSec))
      .send(
        formatError(
          "RATE_LIMITED",
          `Rate limit exceeded (${rule.limit} requests per ${WINDOW_SECONDS}s)`
        )
      );
  }
}

import { env } from "../../config/env.js";
import { query } from "../../lib/db.js";
import { redis, REDIS_KEYS } from "../../lib/redis.js";
import { estimateEtaSeconds, haversineMeters } from "./geo.js";

export interface NearbyRider {
  riderId: string;
  distanceMeters: number;
}

export interface RiderLocationSnapshot {
  riderId: string;
  lat: number;
  lng: number;
  online: boolean;
  updatedAt: string;
}

export async function recordRiderLocation(
  riderId: string,
  lat: number,
  lng: number
): Promise<RiderLocationSnapshot> {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  // Fast write path in Redis: GEO index + seen timestamp + 60s heartbeat TTL
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersSeen, nowSec, riderId);
  pipeline.set(REDIS_KEYS.riderAlive(riderId), "1", "EX", env.RIDER_OFFLINE_SECONDS);
  await pipeline.exec();

  // Persist latest coordinates in Postgres (single PK update)
  await query(
    `UPDATE riders
     SET last_lat = $1,
         last_lng = $2,
         last_seen_at = NOW(),
         is_online = TRUE
     WHERE id = $3`,
    [lat, lng, riderId]
  );

  // Fan out live location + updated ETA to all active orders assigned to this rider
  await publishLocationForActiveOrders(riderId, lat, lng, nowIso);

  return {
    riderId,
    lat,
    lng,
    online: true,
    updatedAt: nowIso,
  };
}

async function publishLocationForActiveOrders(
  riderId: string,
  lat: number,
  lng: number,
  timestamp: string
): Promise<void> {
  const activeOrdersRes = await query<{
    id: string;
    status: string;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.assigned_rider_id = $1
       AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
    [riderId]
  );

  if (activeOrdersRes.rowCount === 0) return;

  const pipeline = redis.pipeline();
  for (const order of activeOrdersRes.rows) {
    let targetLat = Number(order.dropoff_lat);
    let targetLng = Number(order.dropoff_lng);
    let includePickupBuffer = false;

    if (order.status !== "PICKED_UP") {
      // Heading to restaurant first, then dropoff
      const toRest = haversineMeters(lat, lng, Number(order.rest_lat), Number(order.rest_lng));
      const restToDrop = haversineMeters(
        Number(order.rest_lat),
        Number(order.rest_lng),
        targetLat,
        targetLng
      );
      const totalDist = toRest + restToDrop;
      const etaSeconds = estimateEtaSeconds(totalDist, { includePickupBuffer: true });
      pipeline.publish(
        REDIS_KEYS.orderTrackChannel(order.id),
        JSON.stringify({
          type: "location",
          order_id: order.id,
          rider_id: riderId,
          status: order.status,
          lat,
          lng,
          distance_meters: Math.round(totalDist),
          eta_seconds: etaSeconds,
          timestamp,
        })
      );
      continue;
    }

    const dist = haversineMeters(lat, lng, targetLat, targetLng);
    const etaSeconds = estimateEtaSeconds(dist, { includePickupBuffer });
    pipeline.publish(
      REDIS_KEYS.orderTrackChannel(order.id),
      JSON.stringify({
        type: "location",
        order_id: order.id,
        rider_id: riderId,
        status: order.status,
        lat,
        lng,
        distance_meters: Math.round(dist),
        eta_seconds: etaSeconds,
        timestamp,
      })
    );
  }

  await pipeline.exec().catch(() => {});
}

export async function findNearestOnlineRiders(
  lat: number,
  lng: number,
  radiusMeters = env.DISPATCH_RADIUS_METERS,
  count = 25
): Promise<NearbyRider[]> {
  // Redis GEOSEARCH returns [[member, distance], ...] sorted by ascending distance
  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    "FROMLONLAT",
    lng,
    lat,
    "BYRADIUS",
    radiusMeters,
    "m",
    "ASC",
    "COUNT",
    count,
    "WITHDIST"
  )) as Array<[string, string]>;

  if (!raw || raw.length === 0) return [];

  // Filter out riders whose 60s heartbeat TTL has expired
  const alivePipeline = redis.pipeline();
  for (const [riderId] of raw) {
    alivePipeline.exists(REDIS_KEYS.riderAlive(riderId));
  }
  const aliveResults = await alivePipeline.exec();

  const online: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i++) {
    const [riderId, distStr] = raw[i];
    const existsVal = aliveResults?.[i]?.[1];
    if (existsVal === 1) {
      online.push({
        riderId,
        distanceMeters: Number(distStr),
      });
    }
  }

  return online;
}

export async function getRiderLocation(
  riderId: string
): Promise<{ lat: number; lng: number; online: boolean } | null> {
  try {
    const [pos, alive] = await Promise.all([
      redis.geopos(REDIS_KEYS.ridersGeo, riderId),
      redis.exists(REDIS_KEYS.riderAlive(riderId)),
    ]);
    const coords = pos?.[0];
    if (coords && coords[0] !== null && coords[1] !== null) {
      return {
        lng: Number(coords[0]),
        lat: Number(coords[1]),
        online: alive === 1,
      };
    }
  } catch {
    // Fall back to Postgres if Redis unavailable
  }

  const res = await query<{
    last_lat: number | null;
    last_lng: number | null;
    is_online: boolean;
    last_seen_at: Date | null;
  }>(
    `SELECT last_lat, last_lng, is_online, last_seen_at
     FROM riders
     WHERE id = $1`,
    [riderId]
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  if (row.last_lat === null || row.last_lng === null) return null;

  const isRecent =
    row.last_seen_at !== null &&
    Date.now() - row.last_seen_at.getTime() <= env.RIDER_OFFLINE_SECONDS * 1000;

  return {
    lat: Number(row.last_lat),
    lng: Number(row.last_lng),
    online: row.is_online && isRecent,
  };
}

export async function sweepOfflineRiders(): Promise<number> {
  const cutoffSec = Math.floor(Date.now() / 1000) - env.RIDER_OFFLINE_SECONDS;

  const staleIds = await redis.zrangebyscore(
    REDIS_KEYS.ridersSeen,
    "-inf",
    cutoffSec
  );

  if (staleIds.length > 0) {
    const pipeline = redis.pipeline();
    pipeline.zrem(REDIS_KEYS.ridersSeen, ...staleIds);
    pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleIds);
    await pipeline.exec().catch(() => {});

    await query(
      `UPDATE riders
       SET is_online = FALSE
       WHERE id = ANY($1::uuid[])`,
      [staleIds]
    );
  }

  const dbSweep = await query(
    `UPDATE riders
     SET is_online = FALSE
     WHERE is_online = TRUE
       AND (last_seen_at IS NULL OR last_seen_at < NOW() - ($1 || ' seconds')::interval)`,
    [env.RIDER_OFFLINE_SECONDS]
  );

  return Math.max(staleIds.length, dbSweep.rowCount ?? 0);
}

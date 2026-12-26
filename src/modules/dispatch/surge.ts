import { env } from "../../config/env.js";
import { query } from "../../lib/db.js";
import { findNearestOnlineRiders } from "../locations/service.js";

export type SurgeLevel = "NORMAL" | "MODERATE" | "HIGH" | "CRITICAL";

export interface SurgeSnapshot {
  level: SurgeLevel;
  surge_multiplier: number;
  radius_multiplier: number;
  demand_ratio: number;
  unassigned_ready_orders: number;
  available_riders: number;
  effective_radius_meters: number;
  computed_at: string;
}

export function computeSurgeFromCounts(
  unassignedReadyOrders: number,
  availableRiders: number,
  baseRadiusMeters = env.DISPATCH_RADIUS_METERS,
  maxRadiusMeters = env.DISPATCH_MAX_RADIUS_METERS
): SurgeSnapshot {
  const demandRatio = Number(
    (unassignedReadyOrders / Math.max(availableRiders, 1)).toFixed(2)
  );

  let level: SurgeLevel = "NORMAL";
  let surgeMultiplier = 1.0;
  let radiusMultiplier = 1.0;

  if (demandRatio >= 3.5) {
    level = "CRITICAL";
    surgeMultiplier = 2.0;
    radiusMultiplier = 2.0;
  } else if (demandRatio >= 2.0) {
    level = "HIGH";
    surgeMultiplier = 1.5;
    radiusMultiplier = 1.6;
  } else if (demandRatio >= 1.0) {
    level = "MODERATE";
    surgeMultiplier = 1.25;
    radiusMultiplier = 1.3;
  }

  const effectiveRadiusMeters = Math.min(
    Math.round(baseRadiusMeters * radiusMultiplier),
    maxRadiusMeters
  );

  return {
    level,
    surge_multiplier: surgeMultiplier,
    radius_multiplier: radiusMultiplier,
    demand_ratio: demandRatio,
    unassigned_ready_orders: unassignedReadyOrders,
    available_riders: availableRiders,
    effective_radius_meters: effectiveRadiusMeters,
    computed_at: new Date().toISOString(),
  };
}

export async function getSurgeSnapshot(
  lat: number,
  lng: number
): Promise<SurgeSnapshot> {
  const [demandRes, nearby] = await Promise.all([
    query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE status = 'READY'
         AND assigned_rider_id IS NULL`
    ),
    findNearestOnlineRiders(lat, lng, env.DISPATCH_RADIUS_METERS, 200),
  ]);

  let availableRiders = 0;
  if (nearby.length > 0) {
    const capRes = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM riders
       WHERE id = ANY($1::uuid[])
         AND active_orders_count < capacity`,
      [nearby.map((n) => n.riderId)]
    );
    availableRiders = capRes.rows[0]?.count ?? 0;
  }

  return computeSurgeFromCounts(
    demandRes.rows[0]?.count ?? 0,
    availableRiders
  );
}

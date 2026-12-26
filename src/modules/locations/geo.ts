import { env } from "../../config/env.js";

const EARTH_RADIUS_METERS = 6_371_000;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

export function estimateEtaSeconds(
  distanceMeters: number,
  options?: {
    avgSpeedKmh?: number;
    includePickupBuffer?: boolean;
    pickupBufferSeconds?: number;
  }
): number {
  const speedKmh = options?.avgSpeedKmh ?? env.AVG_SPEED_KMH;
  const speedMps = (speedKmh * 1000) / 3600;
  const travelSeconds = distanceMeters / Math.max(speedMps, 1);
  const buffer = options?.includePickupBuffer
    ? (options?.pickupBufferSeconds ?? env.PICKUP_BUFFER_SECONDS)
    : 0;
  return Math.max(30, Math.round(travelSeconds + buffer));
}

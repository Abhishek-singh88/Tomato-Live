import { haversineMeters } from "../locations/geo.js";

export interface RouteOrderPoints {
  orderId: string;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
}

export interface BatchEvaluation {
  compatible: boolean;
  score: number;
  pickupDistanceMeters: number;
  dropoffDistanceMeters: number;
  headingCosine: number;
  reason?: string;
}

const MAX_PICKUP_SEPARATION_METERS = 1500;
const MAX_DROPOFF_SEPARATION_METERS = 2500;
const MIN_HEADING_COSINE = 0.5; // <= ~60 degrees apart

function toLocalVector(
  originLat: number,
  originLng: number,
  destLat: number,
  destLng: number
): { dx: number; dy: number } {
  const cosLat = Math.cos((originLat * Math.PI) / 180);
  const dx = (destLng - originLng) * 111_320 * cosLat;
  const dy = (destLat - originLat) * 110_540;
  return { dx, dy };
}

export function evaluateBatchCompatibility(
  existing: RouteOrderPoints,
  candidate: RouteOrderPoints
): BatchEvaluation {
  const pickupDistanceMeters = Math.round(
    haversineMeters(
      existing.pickupLat,
      existing.pickupLng,
      candidate.pickupLat,
      candidate.pickupLng
    )
  );
  const dropoffDistanceMeters = Math.round(
    haversineMeters(
      existing.dropoffLat,
      existing.dropoffLng,
      candidate.dropoffLat,
      candidate.dropoffLng
    )
  );

  const v1 = toLocalVector(
    existing.pickupLat,
    existing.pickupLng,
    existing.dropoffLat,
    existing.dropoffLng
  );
  const v2 = toLocalVector(
    candidate.pickupLat,
    candidate.pickupLng,
    candidate.dropoffLat,
    candidate.dropoffLng
  );

  const mag1 = Math.hypot(v1.dx, v1.dy);
  const mag2 = Math.hypot(v2.dx, v2.dy);
  const headingCosine =
    mag1 > 10 && mag2 > 10
      ? Number(((v1.dx * v2.dx + v1.dy * v2.dy) / (mag1 * mag2)).toFixed(3))
      : 1; // Very short local trips are treated as aligned

  if (pickupDistanceMeters > MAX_PICKUP_SEPARATION_METERS) {
    return {
      compatible: false,
      score: 0,
      pickupDistanceMeters,
      dropoffDistanceMeters,
      headingCosine,
      reason: "pickups_too_far",
    };
  }

  if (dropoffDistanceMeters > MAX_DROPOFF_SEPARATION_METERS) {
    return {
      compatible: false,
      score: 0,
      pickupDistanceMeters,
      dropoffDistanceMeters,
      headingCosine,
      reason: "dropoffs_too_far",
    };
  }

  if (headingCosine < MIN_HEADING_COSINE) {
    return {
      compatible: false,
      score: 0,
      pickupDistanceMeters,
      dropoffDistanceMeters,
      headingCosine,
      reason: "routes_diverging",
    };
  }

  // Higher score = better batch (closer pickups/dropoffs, better heading alignment)
  const pickupScore = 1 - pickupDistanceMeters / MAX_PICKUP_SEPARATION_METERS;
  const dropoffScore = 1 - dropoffDistanceMeters / MAX_DROPOFF_SEPARATION_METERS;
  const score = Number((0.4 * pickupScore + 0.4 * dropoffScore + 0.2 * headingCosine).toFixed(3));

  return {
    compatible: true,
    score,
    pickupDistanceMeters,
    dropoffDistanceMeters,
    headingCosine,
  };
}

import { query } from "../../lib/db.js";
import {
  estimateEtaSeconds,
  haversineMeters,
} from "../locations/geo.js";
import { getRiderLocation } from "../locations/service.js";

export type DelayReason =
  | "PAYMENT_PENDING"
  | "RESTAURANT_ACCEPTANCE_DELAY"
  | "RESTAURANT_PREP_DELAY"
  | "RIDER_TIMEOUT"
  | "DISPATCH_SHORTAGE"
  | "TRAFFIC_OR_TRANSIT"
  | "CANCELLED"
  | "ON_TIME"
  | "UNKNOWN";

export interface OrderStatusToolResult {
  found: boolean;
  order_id: string;
  status?: string;
  payment_status?: string;
  total?: number;
  assigned_rider_id?: string | null;
  cancel_reason?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface OrderTimelineToolResult {
  order_id: string;
  events: Array<{
    from_status: string | null;
    to_status: string;
    created_at: string;
    seconds_since_previous: number | null;
  }>;
  durations_seconds: {
    placed_to_accepted: number | null;
    accepted_to_ready: number | null;
    ready_to_picked_up: number | null;
    picked_up_to_delivered: number | null;
    time_in_current_status: number | null;
  };
}

export interface RiderLocationEtaToolResult {
  order_id: string;
  assigned_rider_id: string | null;
  rider_location: { lat: number; lng: number; online: boolean } | null;
  distance_meters: number | null;
  eta_seconds: number | null;
}

export interface DispatchAttemptsToolResult {
  order_id: string;
  total_offers: number;
  pending: number;
  accepted: number;
  expired: number;
  declined: number;
  cancelled: number;
}

export async function toolGetOrderStatus(
  orderId: string
): Promise<OrderStatusToolResult> {
  const res = await query<{
    id: string;
    status: string;
    payment_status: string;
    total: string;
    assigned_rider_id: string | null;
    cancel_reason: string | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, status, payment_status, total, assigned_rider_id, cancel_reason, created_at, updated_at
     FROM orders
     WHERE id = $1`,
    [orderId]
  );

  if (res.rowCount === 0) {
    return { found: false, order_id: orderId };
  }

  const row = res.rows[0];
  return {
    found: true,
    order_id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    assigned_rider_id: row.assigned_rider_id,
    cancel_reason: row.cancel_reason,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export async function toolGetOrderTimeline(
  orderId: string
): Promise<OrderTimelineToolResult> {
  const res = await query<{
    from_status: string | null;
    to_status: string;
    created_at: Date;
  }>(
    `SELECT from_status, to_status, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );

  const events: OrderTimelineToolResult["events"] = [];
  const timestamps = new Map<string, number>();

  for (let i = 0; i < res.rows.length; i++) {
    const row = res.rows[i];
    const currMs = row.created_at.getTime();
    const prevMs = i > 0 ? res.rows[i - 1].created_at.getTime() : null;
    if (!timestamps.has(row.to_status)) {
      timestamps.set(row.to_status, currMs);
    }
    events.push({
      from_status: row.from_status,
      to_status: row.to_status,
      created_at: row.created_at.toISOString(),
      seconds_since_previous:
        prevMs !== null ? Math.round((currMs - prevMs) / 1000) : null,
    });
  }

  const diffSec = (a: string, b: string): number | null => {
    const tA = timestamps.get(a);
    const tB = timestamps.get(b);
    if (tA === undefined || tB === undefined) return null;
    return Math.round((tB - tA) / 1000);
  };

  const lastEventMs =
    res.rows.length > 0
      ? res.rows[res.rows.length - 1].created_at.getTime()
      : null;

  return {
    order_id: orderId,
    events,
    durations_seconds: {
      placed_to_accepted: diffSec("PLACED", "ACCEPTED"),
      accepted_to_ready: diffSec("ACCEPTED", "READY"),
      ready_to_picked_up: diffSec("READY", "PICKED_UP"),
      picked_up_to_delivered: diffSec("PICKED_UP", "DELIVERED"),
      time_in_current_status:
        lastEventMs !== null ? Math.round((Date.now() - lastEventMs) / 1000) : null,
    },
  };
}

export async function toolGetRiderLocationAndEta(
  orderId: string
): Promise<RiderLocationEtaToolResult> {
  const res = await query<{
    status: string;
    assigned_rider_id: string | null;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.status, o.assigned_rider_id, o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (res.rowCount === 0 || !res.rows[0].assigned_rider_id) {
    return {
      order_id: orderId,
      assigned_rider_id: null,
      rider_location: null,
      distance_meters: null,
      eta_seconds: null,
    };
  }

  const order = res.rows[0];
  const loc = await getRiderLocation(order.assigned_rider_id!);
  if (!loc) {
    return {
      order_id: orderId,
      assigned_rider_id: order.assigned_rider_id,
      rider_location: null,
      distance_meters: null,
      eta_seconds: null,
    };
  }

  let distanceMeters: number | null = null;
  let etaSeconds: number | null = null;

  if (order.status === "PICKED_UP") {
    distanceMeters = Math.round(
      haversineMeters(loc.lat, loc.lng, Number(order.dropoff_lat), Number(order.dropoff_lng))
    );
    etaSeconds = estimateEtaSeconds(distanceMeters, { includePickupBuffer: false });
  } else if (order.status !== "DELIVERED" && order.status !== "CANCELLED") {
    const toRest = haversineMeters(
      loc.lat,
      loc.lng,
      Number(order.rest_lat),
      Number(order.rest_lng)
    );
    const restToDrop = haversineMeters(
      Number(order.rest_lat),
      Number(order.rest_lng),
      Number(order.dropoff_lat),
      Number(order.dropoff_lng)
    );
    distanceMeters = Math.round(toRest + restToDrop);
    etaSeconds = estimateEtaSeconds(distanceMeters, { includePickupBuffer: true });
  }

  return {
    order_id: orderId,
    assigned_rider_id: order.assigned_rider_id,
    rider_location: loc,
    distance_meters: distanceMeters,
    eta_seconds: etaSeconds,
  };
}

export async function toolGetDispatchAttempts(
  orderId: string
): Promise<DispatchAttemptsToolResult> {
  const res = await query<{ status: string; count: string }>(
    `SELECT status, COUNT(*)::text AS count
     FROM dispatch_offers
     WHERE order_id = $1
     GROUP BY status`,
    [orderId]
  );

  const counts = new Map<string, number>();
  let total = 0;
  for (const row of res.rows) {
    const n = Number(row.count);
    counts.set(row.status, n);
    total += n;
  }

  return {
    order_id: orderId,
    total_offers: total,
    pending: counts.get("PENDING") ?? 0,
    accepted: counts.get("ACCEPTED") ?? 0,
    expired: counts.get("EXPIRED") ?? 0,
    declined: counts.get("DECLINED") ?? 0,
    cancelled: counts.get("CANCELLED") ?? 0,
  };
}

export function classifyDelayReason(facts: {
  order: OrderStatusToolResult;
  timeline: OrderTimelineToolResult;
  dispatch: DispatchAttemptsToolResult;
  eta: RiderLocationEtaToolResult;
}): DelayReason {
  const { order, timeline, dispatch } = facts;

  if (!order.found || !order.status) return "UNKNOWN";
  if (order.status === "CANCELLED") return "CANCELLED";

  if (order.status === "PLACED") {
    if (order.payment_status !== "SUCCEEDED") {
      return "PAYMENT_PENDING";
    }
    if ((timeline.durations_seconds.time_in_current_status ?? 0) > 180) {
      return "RESTAURANT_ACCEPTANCE_DELAY";
    }
    return "ON_TIME";
  }

  if (order.status === "ACCEPTED") {
    if ((timeline.durations_seconds.time_in_current_status ?? 0) > 900) {
      return "RESTAURANT_PREP_DELAY";
    }
    return "ON_TIME";
  }

  if (order.status === "READY") {
    if (dispatch.expired >= 1) {
      return "RIDER_TIMEOUT";
    }
    if (!order.assigned_rider_id) {
      if ((timeline.durations_seconds.time_in_current_status ?? 0) > 120) {
        return "DISPATCH_SHORTAGE";
      }
      return "ON_TIME";
    }
    if ((timeline.durations_seconds.time_in_current_status ?? 0) > 300) {
      return "TRAFFIC_OR_TRANSIT";
    }
    return "ON_TIME";
  }

  if (order.status === "PICKED_UP") {
    if ((timeline.durations_seconds.time_in_current_status ?? 0) > 1200) {
      return "TRAFFIC_OR_TRANSIT";
    }
    return "ON_TIME";
  }

  if (order.status === "DELIVERED") {
    if ((timeline.durations_seconds.accepted_to_ready ?? 0) > 1200) {
      return "RESTAURANT_PREP_DELAY";
    }
    if (dispatch.expired >= 2) {
      return "RIDER_TIMEOUT";
    }
    if ((timeline.durations_seconds.picked_up_to_delivered ?? 0) > 1800) {
      return "TRAFFIC_OR_TRANSIT";
    }
    return "ON_TIME";
  }

  return "UNKNOWN";
}

import { env } from "../../config/env.js";
import { query, withTransaction } from "../../lib/db.js";
import { Errors } from "../../lib/errors.js";
import { redis, REDIS_KEYS } from "../../lib/redis.js";
import { findNearestOnlineRiders } from "../locations/service.js";
import { evaluateBatchCompatibility } from "./batching.js";
import { getSurgeSnapshot } from "./surge.js";

export interface ActiveRiderOffer {
  offer_id: string;
  order_id: string;
}

export interface DispatchOfferCreated {
  offerId: string;
  orderId: string;
  riderId: string;
  distanceMeters: number;
  expiresAt: string;
}

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: "ACCEPTED";
  active_orders_count: number;
  capacity: number;
}

export async function getActiveOffersForRider(
  riderId: string
): Promise<ActiveRiderOffer[]> {
  const res = await query<{ id: string; order_id: string }>(
    `SELECT id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY offered_at ASC`,
    [riderId]
  );

  return res.rows.map((row) => ({
    offer_id: row.id,
    order_id: row.order_id,
  }));
}

/**
 * Attempts to find the nearest available online rider for a READY, unassigned order
 * and creates a 30-second PENDING offer.
 */
export async function createNextDispatchOffer(
  orderId: string
): Promise<{ status: "offered"; offer: DispatchOfferCreated } | { status: "skipped"; reason: string } | { status: "retry"; reason: string }> {
  // Check order state and restaurant/dropoff locations
  const orderRes = await query<{
    id: string;
    status: string;
    assigned_rider_id: string | null;
    dropoff_lat: number;
    dropoff_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.assigned_rider_id, o.dropoff_lat, o.dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (orderRes.rowCount === 0) {
    return { status: "skipped", reason: "order_not_found" };
  }
  const order = orderRes.rows[0];
  if (order.status !== "READY" || order.assigned_rider_id !== null) {
    return { status: "skipped", reason: "order_not_dispatchable" };
  }

  // Do not create a second concurrent PENDING offer for this order
  const pendingRes = await query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId]
  );
  if (pendingRes.rowCount && pendingRes.rowCount > 0) {
    return { status: "skipped", reason: "active_offer_exists" };
  }

  // Riders already offered this order (expired/declined/pending)
  const triedRes = await query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id
     FROM dispatch_offers
     WHERE order_id = $1`,
    [orderId]
  );
  const triedSet = new Set(triedRes.rows.map((r) => r.rider_id));

  // Surge-aware search radius: expand initial radius dynamically when demand > supply
  const surge = await getSurgeSnapshot(
    Number(order.rest_lat),
    Number(order.rest_lng)
  ).catch(() => null);
  const startRadius = surge?.effective_radius_meters ?? env.DISPATCH_RADIUS_METERS;

  const radii = [
    startRadius,
    Math.min(startRadius * 2, env.DISPATCH_MAX_RADIUS_METERS),
    env.DISPATCH_MAX_RADIUS_METERS,
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);

  let chosen: { riderId: string; distanceMeters: number; batched: boolean } | null = null;

  for (const radius of radii) {
    const nearby = await findNearestOnlineRiders(
      Number(order.rest_lat),
      Number(order.rest_lng),
      radius,
      150
    );
    const untriedIds = nearby
      .map((n) => n.riderId)
      .filter((id) => !triedSet.has(id));

    if (untriedIds.length === 0) continue;

    // Prefer riders with free capacity INCLUDING already-pending unexpired offers
    // so concurrent READY orders spread across the fleet instead of piling onto
    // the exact same closest riders.
    const capRes = await query<{
      id: string;
      active_orders_count: number;
      capacity: number;
    }>(
      `SELECT r.id, r.active_orders_count, r.capacity
       FROM riders r
       LEFT JOIN (
         SELECT rider_id, COUNT(*)::int AS pending_count
         FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at > NOW()
         GROUP BY rider_id
       ) p ON p.rider_id = r.id
       WHERE r.id = ANY($1::uuid[])
         AND r.active_orders_count < r.capacity
         AND (r.active_orders_count + COALESCE(p.pending_count, 0)) < r.capacity`,
      [untriedIds]
    );
    const availableMap = new Map(capRes.rows.map((r) => [r.id, r]));

    // Bonus: Check for 2-order route batching among riders currently carrying 1 order
    const batchCandidateRiderIds = capRes.rows
      .filter((r) => r.active_orders_count === 1 && r.capacity >= 2)
      .map((r) => r.id);

    if (batchCandidateRiderIds.length > 0) {
      const activeRes = await query<{
        order_id: string;
        rider_id: string;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }>(
        `SELECT o.id AS order_id, o.assigned_rider_id AS rider_id,
                r.lat AS pickup_lat, r.lng AS pickup_lng,
                o.dropoff_lat, o.dropoff_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.assigned_rider_id = ANY($1::uuid[])
           AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
        [batchCandidateRiderIds]
      );

      let bestBatch: { riderId: string; score: number } | null = null;
      for (const existing of activeRes.rows) {
        const evalResult = evaluateBatchCompatibility(
          {
            orderId: existing.order_id,
            pickupLat: Number(existing.pickup_lat),
            pickupLng: Number(existing.pickup_lng),
            dropoffLat: Number(existing.dropoff_lat),
            dropoffLng: Number(existing.dropoff_lng),
          },
          {
            orderId: order.id,
            pickupLat: Number(order.rest_lat),
            pickupLng: Number(order.rest_lng),
            dropoffLat: Number(order.dropoff_lat),
            dropoffLng: Number(order.dropoff_lng),
          }
        );
        if (evalResult.compatible && (!bestBatch || evalResult.score > bestBatch.score)) {
          bestBatch = { riderId: existing.rider_id, score: evalResult.score };
        }
      }

      if (bestBatch) {
        const distInfo = nearby.find((n) => n.riderId === bestBatch!.riderId);
        if (distInfo) {
          chosen = {
            riderId: bestBatch.riderId,
            distanceMeters: distInfo.distanceMeters,
            batched: true,
          };
          break;
        }
      }
    }

    const candidate = nearby.find(
      (n) => !triedSet.has(n.riderId) && availableMap.has(n.riderId)
    );
    if (candidate) {
      chosen = { ...candidate, batched: false };
      break;
    }
  }

  if (!chosen) {
    return { status: "retry", reason: "no_available_rider" };
  }

  // Atomically verify order still unassigned, rider still has effective capacity, & create offer
  const offer = await withTransaction(async (client) => {
    const lockedOrder = await client.query<{
      status: string;
      assigned_rider_id: string | null;
    }>("SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE", [
      orderId,
    ]);
    if (
      lockedOrder.rowCount === 0 ||
      lockedOrder.rows[0].status !== "READY" ||
      lockedOrder.rows[0].assigned_rider_id !== null
    ) {
      return { kind: "skipped" as const };
    }

    const lockedRider = await client.query<{
      capacity: number;
      active_orders_count: number;
    }>(
      `SELECT capacity, active_orders_count
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [chosen!.riderId]
    );
    if (lockedRider.rowCount === 0) {
      return { kind: "retry" as const };
    }

    const pendingRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [chosen!.riderId]
    );
    const effectiveLoad =
      lockedRider.rows[0].active_orders_count + (pendingRes.rows[0]?.cnt ?? 0);
    if (effectiveLoad >= lockedRider.rows[0].capacity) {
      return { kind: "retry" as const };
    }

    const insertRes = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, distance_meters, expires_at)
       VALUES ($1, $2, 'PENDING', $3, NOW() + ($4 || ' seconds')::interval)
       ON CONFLICT DO NOTHING
       RETURNING id, expires_at`,
      [orderId, chosen!.riderId, chosen!.distanceMeters, env.OFFER_TIMEOUT_SECONDS]
    );

    if (insertRes.rowCount === 0) return { kind: "skipped" as const };

    return {
      kind: "offered" as const,
      offer: {
        offerId: insertRes.rows[0].id,
        orderId,
        riderId: chosen!.riderId,
        distanceMeters: chosen!.distanceMeters,
        expiresAt: insertRes.rows[0].expires_at.toISOString(),
      },
    };
  });

  if (offer.kind === "retry") {
    return { status: "retry", reason: "rider_reserved_concurrently" };
  }
  if (offer.kind === "skipped") {
    return { status: "skipped", reason: "order_state_changed" };
  }

  const createdOffer = offer.offer;

  await redis
    .publish(
      REDIS_KEYS.orderTrackChannel(orderId),
      JSON.stringify({
        type: "offer_sent",
        order_id: orderId,
        offer_id: createdOffer.offerId,
        rider_id: createdOffer.riderId,
        batched: chosen.batched,
        surge_multiplier: surge?.surge_multiplier ?? 1.0,
        expires_at: createdOffer.expiresAt,
        timestamp: new Date().toISOString(),
      })
    )
    .catch(() => {});

  return { status: "offered", offer: createdOffer };
}

/**
 * Marks a PENDING offer as EXPIRED if it timed out.
 * Returns the orderId if it expired and should be re-dispatched.
 */
export async function expireOfferIfPending(
  offerId: string
): Promise<string | null> {
  const res = await query<{ order_id: string }>(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE id = $1
       AND status = 'PENDING'
     RETURNING order_id`,
    [offerId]
  );

  if (res.rowCount === 0) return null;
  return res.rows[0].order_id;
}

/**
 * Accepts a dispatch offer atomically:
 * - Row locks offer, order, and rider inside ONE Postgres transaction
 * - Rejects late accepts after expires_at (410 OFFER_EXPIRED)
 * - Guarantees zero double assignment (order.assigned_rider_id IS NULL)
 * - Guarantees rider capacity never exceeded (active_orders_count < capacity)
 */
export async function acceptDispatchOffer(
  riderId: string,
  offerId: string,
  onExpired?: (orderId: string) => Promise<void>
): Promise<AcceptOfferResult> {
  let expiredOrderId: string | null = null;

  const outcome = await withTransaction(async (client) => {
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, rider_id, status, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE id = $1 AND rider_id = $2
       FOR UPDATE`,
      [offerId, riderId]
    );

    if (offerRes.rowCount === 0) {
      throw Errors.notFound("Dispatch offer not found for this rider", "OFFER_NOT_FOUND");
    }

    const offer = offerRes.rows[0];

    if (offer.status === "EXPIRED" || offer.status === "CANCELLED") {
      throw Errors.gone(
        `Offer is no longer valid (status: ${offer.status})`,
        "OFFER_EXPIRED"
      );
    }

    if (offer.status === "ACCEPTED") {
      throw Errors.conflict("Offer has already been accepted", undefined, "OFFER_ALREADY_ACCEPTED");
    }

    if (offer.is_expired) {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1`,
        [offerId]
      );
      expiredOrderId = offer.order_id;
      return { expired: true as const };
    }

    // Lock order row first, then rider row (consistent lock ordering avoids deadlocks)
    const orderRes = await client.query<{
      id: string;
      status: string;
      assigned_rider_id: string | null;
    }>(
      `SELECT id, status, assigned_rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [offer.order_id]
    );

    if (orderRes.rowCount === 0) {
      throw Errors.notFound("Order not found", "ORDER_NOT_FOUND");
    }
    const order = orderRes.rows[0];

    if (order.assigned_rider_id !== null) {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE id = $1`,
        [offerId]
      );
      throw Errors.conflict(
        "Order has already been assigned to another rider",
        undefined,
        "ORDER_ALREADY_ASSIGNED"
      );
    }

    if (order.status !== "READY") {
      throw Errors.conflict(
        `Order cannot be accepted in status '${order.status}'`,
        undefined,
        "ORDER_NOT_READY"
      );
    }

    const riderRes = await client.query<{
      id: string;
      capacity: number;
      active_orders_count: number;
    }>(
      `SELECT id, capacity, active_orders_count
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [riderId]
    );

    if (riderRes.rowCount === 0) {
      throw Errors.notFound("Rider not found", "RIDER_NOT_FOUND");
    }
    const rider = riderRes.rows[0];

    if (rider.active_orders_count >= rider.capacity) {
      throw Errors.conflict(
        "Rider is already at maximum delivery capacity",
        { active_orders_count: rider.active_orders_count, capacity: rider.capacity },
        "RIDER_AT_CAPACITY"
      );
    }

    // Perform atomic assignment
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1`,
      [offerId]
    );

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId]
    );

    await client.query(
      `UPDATE orders
       SET assigned_rider_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [riderId, offer.order_id]
    );

    const updatedRiderRes = await client.query<{
      active_orders_count: number;
      capacity: number;
    }>(
      `UPDATE riders
       SET active_orders_count = active_orders_count + 1
       WHERE id = $1
       RETURNING active_orders_count, capacity`,
      [riderId]
    );

    return {
      expired: false as const,
      result: {
        offer_id: offerId,
        order_id: offer.order_id,
        rider_id: riderId,
        status: "ACCEPTED" as const,
        active_orders_count: updatedRiderRes.rows[0].active_orders_count,
        capacity: updatedRiderRes.rows[0].capacity,
      },
    };
  });

  if (outcome.expired && expiredOrderId) {
    if (onExpired) {
      await onExpired(expiredOrderId).catch(() => {});
    }
    throw Errors.gone("Dispatch offer has expired", "OFFER_EXPIRED");
  }

  const result = outcome.result!;

  // Track active assignment in Redis and notify subscribers
  await Promise.allSettled([
    redis.sadd(REDIS_KEYS.riderActiveOrders(riderId), result.order_id),
    redis.publish(
      REDIS_KEYS.orderTrackChannel(result.order_id),
      JSON.stringify({
        type: "rider_assigned",
        order_id: result.order_id,
        rider_id: riderId,
        timestamp: new Date().toISOString(),
      })
    ),
  ]);

  return result;
}

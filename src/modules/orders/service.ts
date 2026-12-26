import crypto from "node:crypto";
import { AuthTokenPayload } from "../../lib/auth.js";
import { query, withTransaction } from "../../lib/db.js";
import { AppError, Errors } from "../../lib/errors.js";
import { redis, REDIS_KEYS } from "../../lib/redis.js";
import {
  OrderStatus,
  PaymentStatus,
  validateOrderTransition,
} from "./stateMachine.js";

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItem[];
  total?: number;
  dropoff_lat?: number;
  dropoff_lng?: number;
  dropoff?: {
    lat: number;
    lng: number;
  };
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: OrderItem[];
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  cancel_reason: string | null;
  delay_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  dropoff: { lat: number; lng: number };
  cancel_reason: string | null;
  delay_reason: string | null;
  created_at: string;
  updated_at: string;
}

export function serializeOrder(row: OrderRow): OrderResponse {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: Array.isArray(row.items) ? row.items : [],
    dropoff: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
    cancel_reason: row.cancel_reason,
    delay_reason: row.delay_reason,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

type OrderReadyHook = (orderId: string) => Promise<void>;
let orderReadyHook: OrderReadyHook = async () => {};

/**
 * Allows the async dispatch queue worker (Phase 5) to subscribe to READY orders
 * without coupling the HTTP handler directly to dispatch logic.
 */
export function registerOrderReadyHook(hook: OrderReadyHook): void {
  orderReadyHook = hook;
}

export function computeOrderRequestHash(
  customerId: string,
  input: CreateOrderInput,
  total: number,
  dropoffLat: number,
  dropoffLng: number
): string {
  const normalized = JSON.stringify({
    customerId,
    restaurant_id: input.restaurant_id,
    items: input.items ?? [],
    total: Number(total.toFixed(2)),
    dropoff_lat: Number(dropoffLat.toFixed(6)),
    dropoff_lng: Number(dropoffLng.toFixed(6)),
  });
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function computeTotal(input: CreateOrderInput): number {
  if (typeof input.total === "number" && Number.isFinite(input.total)) {
    return Number(input.total.toFixed(2));
  }
  if (input.items && input.items.length > 0) {
    const sum = input.items.reduce(
      (acc, item) => acc + item.price * item.quantity,
      0
    );
    return Number(sum.toFixed(2));
  }
  throw Errors.badRequest("Provide either 'total' or a non-empty 'items' array");
}

export async function createOrder(
  user: AuthTokenPayload,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: OrderResponse; replayed: boolean }> {
  const total = computeTotal(input);
  if (total < 0) {
    throw Errors.badRequest("Order total cannot be negative");
  }

  // Look up restaurant coordinates so dropoff defaults nearby if omitted
  const restRes = await query<{ id: string; lat: number; lng: number }>(
    "SELECT id, lat, lng FROM restaurants WHERE id = $1",
    [input.restaurant_id]
  );
  if (restRes.rowCount === 0) {
    throw Errors.notFound("Restaurant not found", "RESTAURANT_NOT_FOUND");
  }
  const restaurant = restRes.rows[0];

  const dropoffLat =
    input.dropoff?.lat ?? input.dropoff_lat ?? Number((restaurant.lat + 0.008).toFixed(6));
  const dropoffLng =
    input.dropoff?.lng ?? input.dropoff_lng ?? Number((restaurant.lng + 0.008).toFixed(6));

  const requestHash = computeOrderRequestHash(
    user.sub,
    input,
    total,
    dropoffLat,
    dropoffLng
  );

  // Fast path: check existing idempotency key before starting write transaction
  const existingFast = await query<{
    customer_id: string;
    request_hash: string;
    order_id: string;
  }>(
    `SELECT customer_id, request_hash, order_id
     FROM idempotency_keys
     WHERE key = $1`,
    [idempotencyKey]
  );
  if (existingFast.rowCount && existingFast.rowCount > 0) {
    const rec = existingFast.rows[0];
    if (rec.customer_id !== user.sub || rec.request_hash !== requestHash) {
      throw Errors.conflict(
        "Idempotency-Key was already used with a different request payload",
        undefined,
        "IDEMPOTENCY_KEY_REUSED"
      );
    }
    const orderRes = await query<OrderRow>("SELECT * FROM orders WHERE id = $1", [
      rec.order_id,
    ]);
    return { order: serializeOrder(orderRes.rows[0]), replayed: true };
  }

  try {
    const createdOrder = await withTransaction(async (client) => {
      const orderRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status,
           total, items, dropoff_lat, dropoff_lng, idempotency_key
         )
         VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7)
         RETURNING *`,
        [
          user.sub,
          restaurant.id,
          total,
          JSON.stringify(input.items ?? []),
          dropoffLat,
          dropoffLng,
          idempotencyKey,
        ]
      );
      const order = orderRes.rows[0];

      await client.query(
        `INSERT INTO idempotency_keys (key, customer_id, request_hash, order_id, response_status)
         VALUES ($1, $2, $3, $4, 201)`,
        [idempotencyKey, user.sub, requestHash, order.id]
      );

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, NULL, 'PLACED', $2, $3, $4::jsonb)`,
        [order.id, user.sub, user.role, JSON.stringify({ idempotency_key: idempotencyKey })]
      );

      return order;
    });

    return { order: serializeOrder(createdOrder), replayed: false };
  } catch (err: unknown) {
    // Handle concurrent duplicate Idempotency-Key race (Postgres unique_violation 23505)
    const pgErr = err as { code?: string };
    if (pgErr?.code === "23505") {
      const existing = await query<{
        customer_id: string;
        request_hash: string;
        order_id: string;
      }>(
        `SELECT customer_id, request_hash, order_id
         FROM idempotency_keys
         WHERE key = $1`,
        [idempotencyKey]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        const rec = existing.rows[0];
        if (rec.customer_id !== user.sub || rec.request_hash !== requestHash) {
          throw Errors.conflict(
            "Idempotency-Key was already used with a different request payload",
            undefined,
            "IDEMPOTENCY_KEY_REUSED"
          );
        }
        const orderRes = await query<OrderRow>("SELECT * FROM orders WHERE id = $1", [
          rec.order_id,
        ]);
        return { order: serializeOrder(orderRes.rows[0]), replayed: true };
      }
    }
    throw err;
  }
}

export async function getOrderById(
  orderId: string,
  user: AuthTokenPayload
): Promise<OrderResponse & { events: Array<Record<string, unknown>> }> {
  const orderRes = await query<OrderRow>("SELECT * FROM orders WHERE id = $1", [
    orderId,
  ]);
  if (orderRes.rowCount === 0) {
    throw Errors.notFound("Order not found", "ORDER_NOT_FOUND");
  }
  const order = orderRes.rows[0];

  const isAdmin = user.role === "admin";
  const isOwner = user.role === "customer" && order.customer_id === user.sub;
  const isRestaurant =
    user.role === "restaurant" && order.restaurant_id === user.actorId;
  let isRider =
    user.role === "rider" &&
    Boolean(order.assigned_rider_id && order.assigned_rider_id === user.actorId);

  if (!isRider && user.role === "rider" && user.actorId) {
    const offerRes = await query(
      `SELECT 1 FROM dispatch_offers
       WHERE order_id = $1 AND rider_id = $2
       LIMIT 1`,
      [orderId, user.actorId]
    );
    isRider = Boolean(offerRes.rowCount && offerRes.rowCount > 0);
  }

  if (!isAdmin && !isOwner && !isRestaurant && !isRider) {
    throw Errors.forbidden("You do not have access to this order");
  }

  const eventsRes = await query<{
    id: string;
    from_status: string | null;
    to_status: string;
    actor_id: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT id, from_status, to_status, actor_id, actor_role, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );

  return {
    ...serializeOrder(order),
    events: eventsRes.rows.map((e) => ({
      id: e.id,
      from_status: e.from_status,
      to_status: e.to_status,
      actor_id: e.actor_id,
      actor_role: e.actor_role,
      metadata: e.metadata,
      created_at: e.created_at.toISOString(),
    })),
  };
}

export async function transitionOrderStatus(
  orderId: string,
  targetStatus: OrderStatus,
  user: AuthTokenPayload,
  reason?: string
): Promise<OrderResponse> {
  const updated = await withTransaction(async (client) => {
    const orderRes = await client.query<OrderRow>(
      "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (orderRes.rowCount === 0) {
      throw Errors.notFound("Order not found", "ORDER_NOT_FOUND");
    }
    const order = orderRes.rows[0];

    const check = validateOrderTransition({
      from: order.status,
      to: targetStatus,
      role: user.role,
      paymentStatus: order.payment_status,
      isOrderOwner: order.customer_id === user.sub,
      isAssignedRestaurant: Boolean(user.actorId && order.restaurant_id === user.actorId),
      isAssignedRider: Boolean(
        user.actorId &&
          order.assigned_rider_id &&
          order.assigned_rider_id === user.actorId
      ),
    });

    if (!check.allowed) {
      throw new AppError(
        check.statusCode ?? 409,
        check.code ?? "ILLEGAL_TRANSITION",
        check.message ?? "Order transition not allowed"
      );
    }

    const cancelReason =
      targetStatus === "CANCELLED" ? (reason ?? "Cancelled by actor") : order.cancel_reason;

    const updateRes = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $1,
           cancel_reason = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [targetStatus, cancelReason, orderId]
    );
    const nextOrder = updateRes.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        orderId,
        order.status,
        targetStatus,
        user.sub,
        user.role,
        JSON.stringify(reason ? { reason } : {}),
      ]
    );

    // Release rider capacity when order completes or is cancelled
    if (
      (targetStatus === "DELIVERED" || targetStatus === "CANCELLED") &&
      order.assigned_rider_id
    ) {
      await client.query(
        `UPDATE riders
         SET active_orders_count = GREATEST(active_orders_count - 1, 0)
         WHERE id = $1`,
        [order.assigned_rider_id]
      );
    }

    // Cancel any open pending dispatch offers if order is cancelled
    if (targetStatus === "CANCELLED") {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    return nextOrder;
  });

  // Notify realtime tracking subscribers (best-effort)
  const serialized = serializeOrder(updated);
  await redis
    .publish(
      REDIS_KEYS.orderTrackChannel(orderId),
      JSON.stringify({
        type: "status",
        order_id: orderId,
        status: updated.status,
        assigned_rider_id: updated.assigned_rider_id,
        timestamp: new Date().toISOString(),
      })
    )
    .catch(() => {});

  // Cleanly remove order from rider's Redis active set on completion/cancel
  if (
    (targetStatus === "DELIVERED" || targetStatus === "CANCELLED") &&
    updated.assigned_rider_id
  ) {
    await redis
      .srem(REDIS_KEYS.riderActiveOrders(updated.assigned_rider_id), orderId)
      .catch(() => {});
  }

  // Enqueue async dispatch worker when order becomes READY (never inside HTTP logic)
  if (targetStatus === "READY") {
    await orderReadyHook(orderId);
  }

  return serialized;
}

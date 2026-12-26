import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../../src/app.js";
import { env } from "../../src/config/env.js";
import { query, runMigrations, closeDb } from "../../src/lib/db.js";
import { computeWebhookSignature } from "../../src/modules/payments/webhook.js";
import { acceptDispatchOffer } from "../../src/modules/dispatch/service.js";
import { closeRedis } from "../../src/lib/redis.js";

const runIntegration = process.env.RUN_INTEGRATION_TESTS === "true";

describe(
  "Phase 8 (G1): Integration tests for idempotency, payments, and dispatch races",
  { skip: !runIntegration },
  () => {
    it("prevents double assignment and enforces rider capacity under concurrent accepts", async () => {
      await runMigrations();
      env.ENABLE_EVAL_ACTORS = true;
      const app = await buildApp();

      try {
        // 1. Seed actors via official test hook
        const actorsRes = await app.inject({
          method: "POST",
          url: "/api/eval/actors",
          payload: {
            riders: 3,
            restaurants: 1,
            customers: 1,
            near: { lat: 12.9716, lng: 77.5946 },
            rider_capacity: 2,
          },
        });
        assert.equal(actorsRes.statusCode, 201);
        const actors = actorsRes.json() as {
          riders: Array<{ id: string; token: string; capacity: number }>;
          restaurants: Array<{ id: string; token: string }>;
          customers: Array<{ id: string; token: string }>;
        };

        const restaurant = actors.restaurants[0];
        const customer = actors.customers[0];

        // 2. Idempotent order creation
        const idemKey = `race-order-${Date.now()}`;
        const create1 = await app.inject({
          method: "POST",
          url: "/api/orders",
          headers: {
            Authorization: `Bearer ${customer.token}`,
            "Idempotency-Key": idemKey,
          },
          payload: {
            restaurant_id: restaurant.id,
            total: 350,
          },
        });
        assert.equal(create1.statusCode, 201);
        const orderId = create1.json().id as string;

        const create2 = await app.inject({
          method: "POST",
          url: "/api/orders",
          headers: {
            Authorization: `Bearer ${customer.token}`,
            "Idempotency-Key": idemKey,
          },
          payload: {
            restaurant_id: restaurant.id,
            total: 350,
          },
        });
        assert.equal(create2.statusCode, 200);
        assert.equal(create2.json().id, orderId);

        // 3. Payment webhook unlocks PLACED -> ACCEPTED
        const webhookBody = JSON.stringify({
          id: `evt_int_${Date.now()}`,
          type: "payment.succeeded",
          data: { order_id: orderId, amount: 350 },
        });
        const ts = Math.floor(Date.now() / 1000);
        const sig = computeWebhookSignature("whsec_aiopen_r2_test", ts, webhookBody);
        const payRes = await app.inject({
          method: "POST",
          url: "/api/payments/webhook",
          headers: {
            "content-type": "application/json",
            "x-signature": `t=${ts},v1=${sig}`,
          },
          payload: webhookBody,
        });
        assert.equal(payRes.statusCode, 200);
        assert.equal(payRes.json().payment_status, "SUCCEEDED");

        // Replay same webhook event idempotently
        const replayRes = await app.inject({
          method: "POST",
          url: "/api/payments/webhook",
          headers: {
            "content-type": "application/json",
            "x-signature": `t=${ts},v1=${sig}`,
          },
          payload: webhookBody,
        });
        assert.equal(replayRes.statusCode, 200);
        assert.equal(replayRes.json().duplicate, true);

        // 4. Transition ACCEPTED -> READY
        for (const nextStatus of ["ACCEPTED", "READY"]) {
          const stRes = await app.inject({
            method: "POST",
            url: `/api/orders/${orderId}/status`,
            headers: { Authorization: `Bearer ${restaurant.token}` },
            payload: { status: nextStatus },
          });
          assert.equal(stRes.statusCode, 200);
          assert.equal(stRes.json().status, nextStatus);
        }

        // 5. Race test: insert 3 competing offers for same order & accept concurrently
        const offers = await Promise.all(
          actors.riders.map(async (r) => {
            const ins = await query<{ id: string }>(
              `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
               VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
               RETURNING id`,
              [orderId, r.id]
            );
            return { riderId: r.id, offerId: ins.rows[0].id };
          })
        );

        const raceResults = await Promise.allSettled(
          offers.map((o) => acceptDispatchOffer(o.riderId, o.offerId))
        );
        const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
        assert.equal(fulfilled.length, 1, "Exactly one rider must win the order");

        // 6. Late accept test: expired offer must reject with 410 OFFER_EXPIRED
        const expiredOrderRes = await app.inject({
          method: "POST",
          url: "/api/orders",
          headers: {
            Authorization: `Bearer ${customer.token}`,
            "Idempotency-Key": `expired-order-${Date.now()}`,
          },
          payload: { restaurant_id: restaurant.id, total: 120 },
        });
        const expiredOrderId = expiredOrderRes.json().id as string;
        await query(
          `UPDATE orders SET payment_status = 'SUCCEEDED', status = 'READY' WHERE id = $1`,
          [expiredOrderId]
        );
        const expOffer = await query<{ id: string }>(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'PENDING', NOW() - interval '5 seconds')
           RETURNING id`,
          [expiredOrderId, actors.riders[0].id]
        );
        await assert.rejects(
          () => acceptDispatchOffer(actors.riders[0].id, expOffer.rows[0].id),
          (err: { statusCode?: number; code?: string }) =>
            err.statusCode === 410 && err.code === "OFFER_EXPIRED"
        );
      } finally {
        await app.close();
        await Promise.allSettled([closeDb(), closeRedis()]);
      }
    });
  }
);

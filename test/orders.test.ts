import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { signToken } from "../src/lib/auth.js";
import { validateOrderTransition } from "../src/modules/orders/stateMachine.js";

describe("Phase 2: Order State Machine & Validation", () => {
  it("allows valid forward flow when roles and payment succeed", () => {
    const r1 = validateOrderTransition({
      from: "PLACED",
      to: "ACCEPTED",
      role: "restaurant",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: true,
      isAssignedRider: false,
    });
    assert.equal(r1.allowed, true);

    const r2 = validateOrderTransition({
      from: "ACCEPTED",
      to: "READY",
      role: "restaurant",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: true,
      isAssignedRider: false,
    });
    assert.equal(r2.allowed, true);

    const r3 = validateOrderTransition({
      from: "READY",
      to: "PICKED_UP",
      role: "rider",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: false,
      isAssignedRider: true,
    });
    assert.equal(r3.allowed, true);

    const r4 = validateOrderTransition({
      from: "PICKED_UP",
      to: "DELIVERED",
      role: "rider",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: false,
      isAssignedRider: true,
    });
    assert.equal(r4.allowed, true);
  });

  it("blocks PLACED -> ACCEPTED until payment succeeds", () => {
    const res = validateOrderTransition({
      from: "PLACED",
      to: "ACCEPTED",
      role: "restaurant",
      paymentStatus: "PENDING",
      isOrderOwner: false,
      isAssignedRestaurant: true,
      isAssignedRider: false,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, "PAYMENT_REQUIRED");
    assert.equal(res.statusCode, 409);
  });

  it("rejects illegal jumps like PLACED -> DELIVERED or DELIVERED -> CANCELLED", () => {
    const jump = validateOrderTransition({
      from: "PLACED",
      to: "DELIVERED",
      role: "admin",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: false,
      isAssignedRider: false,
    });
    assert.equal(jump.allowed, false);
    assert.equal(jump.code, "ILLEGAL_TRANSITION");

    const fromTerminal = validateOrderTransition({
      from: "DELIVERED",
      to: "CANCELLED",
      role: "admin",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: false,
      isAssignedRider: false,
    });
    assert.equal(fromTerminal.allowed, false);
    assert.equal(fromTerminal.code, "ILLEGAL_TRANSITION");
  });

  it("enforces cancellation role rules", () => {
    // Customer can cancel PLACED own order
    assert.equal(
      validateOrderTransition({
        from: "PLACED",
        to: "CANCELLED",
        role: "customer",
        paymentStatus: "PENDING",
        isOrderOwner: true,
        isAssignedRestaurant: false,
        isAssignedRider: false,
      }).allowed,
      true
    );

    // Customer cannot cancel READY order
    const readyCancel = validateOrderTransition({
      from: "READY",
      to: "CANCELLED",
      role: "customer",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: true,
      isAssignedRestaurant: false,
      isAssignedRider: false,
    });
    assert.equal(readyCancel.allowed, false);
    assert.equal(readyCancel.statusCode, 403);

    // Restaurant cannot cancel PICKED_UP order
    const pickedCancel = validateOrderTransition({
      from: "PICKED_UP",
      to: "CANCELLED",
      role: "restaurant",
      paymentStatus: "SUCCEEDED",
      isOrderOwner: false,
      isAssignedRestaurant: true,
      isAssignedRider: false,
    });
    assert.equal(pickedCancel.allowed, false);
    assert.equal(pickedCancel.statusCode, 403);

    // Admin can cancel PICKED_UP order
    assert.equal(
      validateOrderTransition({
        from: "PICKED_UP",
        to: "CANCELLED",
        role: "admin",
        paymentStatus: "SUCCEEDED",
        isOrderOwner: false,
        isAssignedRestaurant: false,
        isAssignedRider: false,
      }).allowed,
      true
    );
  });

  it("rejects POST /api/orders when Idempotency-Key header is missing", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "11111111-1111-1111-1111-111111111111",
        role: "customer",
        actorId: "11111111-1111-1111-1111-111111111111",
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { Authorization: `Bearer ${token}` },
        payload: {
          restaurant_id: "22222222-2222-2222-2222-222222222222",
          total: 250,
        },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, "MISSING_IDEMPOTENCY_KEY");
    } finally {
      await app.close();
    }
  });
});

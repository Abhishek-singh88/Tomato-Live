import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { signToken } from "../src/lib/auth.js";
import { classifyDelayReason } from "../src/modules/support/tools.js";

const emptyTimeline = (timeInCurrent = 0, acceptedToReady: number | null = null) => ({
  order_id: "ord-1",
  events: [],
  durations_seconds: {
    placed_to_accepted: null,
    accepted_to_ready: acceptedToReady,
    ready_to_picked_up: null,
    picked_up_to_delivered: null,
    time_in_current_status: timeInCurrent,
  },
});

const emptyDispatch = (expired = 0) => ({
  order_id: "ord-1",
  total_offers: expired,
  pending: 0,
  accepted: 0,
  expired,
  declined: 0,
  cancelled: 0,
});

const emptyEta = {
  order_id: "ord-1",
  assigned_rider_id: null,
  rider_location: null,
  distance_meters: null,
  eta_seconds: null,
};

describe("Phase 7: AI Support & Delay Classification", () => {
  it("classifies PAYMENT_PENDING when order is PLACED and unpaid", () => {
    const reason = classifyDelayReason({
      order: { found: true, order_id: "ord-1", status: "PLACED", payment_status: "PENDING" },
      timeline: emptyTimeline(300),
      dispatch: emptyDispatch(),
      eta: emptyEta,
    });
    assert.equal(reason, "PAYMENT_PENDING");
  });

  it("classifies RESTAURANT_PREP_DELAY when ACCEPTED exceeds 15 minutes", () => {
    const reason = classifyDelayReason({
      order: { found: true, order_id: "ord-1", status: "ACCEPTED", payment_status: "SUCCEEDED" },
      timeline: emptyTimeline(1200),
      dispatch: emptyDispatch(),
      eta: emptyEta,
    });
    assert.equal(reason, "RESTAURANT_PREP_DELAY");
  });

  it("classifies RIDER_TIMEOUT when READY has expired dispatch offers", () => {
    const reason = classifyDelayReason({
      order: {
        found: true,
        order_id: "ord-1",
        status: "READY",
        payment_status: "SUCCEEDED",
        assigned_rider_id: null,
      },
      timeline: emptyTimeline(90),
      dispatch: emptyDispatch(2),
      eta: emptyEta,
    });
    assert.equal(reason, "RIDER_TIMEOUT");
  });

  it("classifies DISPATCH_SHORTAGE when READY has no rider after 2 minutes with zero expired offers", () => {
    const reason = classifyDelayReason({
      order: {
        found: true,
        order_id: "ord-1",
        status: "READY",
        payment_status: "SUCCEEDED",
        assigned_rider_id: null,
      },
      timeline: emptyTimeline(180),
      dispatch: emptyDispatch(0),
      eta: emptyEta,
    });
    assert.equal(reason, "DISPATCH_SHORTAGE");
  });

  it("asks for order_id without inventing a status when omitted", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "11111111-1111-1111-1111-111111111111",
        role: "customer",
        actorId: "11111111-1111-1111-1111-111111111111",
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/support/ask",
        headers: { Authorization: `Bearer ${token}` },
        payload: { question: "Where is my order?" },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.grounded, true);
      assert.equal(body.status, null);
      assert.equal(body.delay_reason, "UNKNOWN");
      assert.ok(body.answer.toLowerCase().includes("order_id"));
    } finally {
      await app.close();
    }
  });
});

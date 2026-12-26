import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { evaluateBatchCompatibility } from "../src/modules/dispatch/batching.js";
import { computeSurgeFromCounts } from "../src/modules/dispatch/surge.js";

describe("Phase 9 (Bonus): Route Batching & Surge-Aware Dispatch", () => {
  it("batches two nearby orders traveling in the same direction", () => {
    const result = evaluateBatchCompatibility(
      {
        orderId: "ord-1",
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropoffLat: 12.9900,
        dropoffLng: 77.6050,
      },
      {
        orderId: "ord-2",
        pickupLat: 12.9740,
        pickupLng: 77.5960,
        dropoffLat: 12.9920,
        dropoffLng: 77.6065,
      }
    );
    assert.equal(result.compatible, true);
    assert.ok(result.score > 0.5);
    assert.ok(result.headingCosine > 0.9);
  });

  it("rejects batching when orders travel in opposite directions", () => {
    const result = evaluateBatchCompatibility(
      {
        orderId: "ord-1",
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropoffLat: 12.9900,
        dropoffLng: 77.5946, // North
      },
      {
        orderId: "ord-2",
        pickupLat: 12.9720,
        pickupLng: 77.5946,
        dropoffLat: 12.9550,
        dropoffLng: 77.5946, // South
      }
    );
    assert.equal(result.compatible, false);
    assert.equal(result.reason, "dropoffs_too_far");
  });

  it("rejects batching when pickups are too far apart", () => {
    const result = evaluateBatchCompatibility(
      {
        orderId: "ord-1",
        pickupLat: 12.9716,
        pickupLng: 77.5946,
        dropoffLat: 12.9900,
        dropoffLng: 77.6050,
      },
      {
        orderId: "ord-2",
        pickupLat: 13.0200,
        pickupLng: 77.6400,
        dropoffLat: 13.0300,
        dropoffLng: 77.6500,
      }
    );
    assert.equal(result.compatible, false);
    assert.equal(result.reason, "pickups_too_far");
  });

  it("scales surge multiplier and dispatch radius across demand tiers", () => {
    const normal = computeSurgeFromCounts(5, 10, 5000, 15000);
    assert.equal(normal.level, "NORMAL");
    assert.equal(normal.surge_multiplier, 1.0);
    assert.equal(normal.effective_radius_meters, 5000);

    const moderate = computeSurgeFromCounts(12, 10, 5000, 15000);
    assert.equal(moderate.level, "MODERATE");
    assert.equal(moderate.surge_multiplier, 1.25);
    assert.equal(moderate.effective_radius_meters, 6500);

    const high = computeSurgeFromCounts(25, 10, 5000, 15000);
    assert.equal(high.level, "HIGH");
    assert.equal(high.surge_multiplier, 1.5);
    assert.equal(high.effective_radius_meters, 8000);

    const critical = computeSurgeFromCounts(40, 10, 5000, 15000);
    assert.equal(critical.level, "CRITICAL");
    assert.equal(critical.surge_multiplier, 2.0);
    assert.equal(critical.effective_radius_meters, 10000);
  });

  it("exposes GET /api/dispatch/surge in OpenAPI docs", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: "/docs/json" });
      assert.equal(res.statusCode, 200);
      assert.ok(res.json().paths["/api/dispatch/surge"]);
    } finally {
      await app.close();
    }
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { signToken } from "../src/lib/auth.js";
import {
  estimateEtaSeconds,
  haversineMeters,
} from "../src/modules/locations/geo.js";

describe("Phase 4: Rider Locations & ETA", () => {
  it("computes accurate Haversine distance", () => {
    const zero = haversineMeters(12.9716, 77.5946, 12.9716, 77.5946);
    assert.equal(Math.round(zero), 0);

    // ~1 degree latitude is ~111.19 km
    const oneDeg = haversineMeters(12.0, 77.0, 13.0, 77.0);
    assert.ok(oneDeg > 110_000 && oneDeg < 112_500);
  });

  it("estimates sensible ETA with and without pickup buffer", () => {
    // 5 km at 25 km/h = 720 seconds
    const direct = estimateEtaSeconds(5000, {
      avgSpeedKmh: 25,
      includePickupBuffer: false,
    });
    assert.equal(direct, 720);

    const withBuffer = estimateEtaSeconds(5000, {
      avgSpeedKmh: 25,
      includePickupBuffer: true,
      pickupBufferSeconds: 120,
    });
    assert.equal(withBuffer, 840);
  });

  it("enforces rider ownership and lat/lng validation on POST /api/riders/:id/location", async () => {
    const app = await buildApp();
    try {
      const otherRiderToken = signToken({
        sub: "11111111-1111-1111-1111-111111111111",
        role: "rider",
        actorId: "11111111-1111-1111-1111-111111111111",
      });

      const forbiddenRes = await app.inject({
        method: "POST",
        url: "/api/riders/22222222-2222-2222-2222-222222222222/location",
        headers: { Authorization: `Bearer ${otherRiderToken}` },
        payload: { lat: 12.97, lng: 77.59 },
      });
      assert.equal(forbiddenRes.statusCode, 403);

      const invalidCoordRes = await app.inject({
        method: "POST",
        url: "/api/riders/11111111-1111-1111-1111-111111111111/location",
        headers: { Authorization: `Bearer ${otherRiderToken}` },
        payload: { lat: 199, lng: 77.59 },
      });
      assert.equal(invalidCoordRes.statusCode, 400);
      assert.equal(invalidCoordRes.json().error.code, "VALIDATION_ERROR");
    } finally {
      await app.close();
    }
  });
});

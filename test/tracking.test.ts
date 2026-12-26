import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { formatSseEvent } from "../src/modules/tracking/hub.js";

describe("Phase 6: Realtime Tracking (SSE)", () => {
  it("formats SSE events with event name and JSON data line", () => {
    const out = formatSseEvent("location", {
      order_id: "ord-1",
      lat: 12.97,
      lng: 77.59,
      eta_seconds: 420,
    });
    assert.ok(out.startsWith("event: location\ndata: "));
    assert.ok(out.endsWith("\n\n"));
    const jsonLine = out.split("\n")[1].replace(/^data: /, "");
    assert.deepEqual(JSON.parse(jsonLine), {
      order_id: "ord-1",
      lat: 12.97,
      lng: 77.59,
      eta_seconds: 420,
    });
  });

  it("requires authentication on GET /api/orders/:id/track", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/orders/11111111-1111-1111-1111-111111111111/track",
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error.code, "MISSING_TOKEN");
    } finally {
      await app.close();
    }
  });

  it("exposes /api/orders/{id}/track in OpenAPI docs", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: "/docs/json" });
      assert.equal(res.statusCode, 200);
      assert.ok(res.json().paths["/api/orders/{id}/track"]);
    } finally {
      await app.close();
    }
  });
});

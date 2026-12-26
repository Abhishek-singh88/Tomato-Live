import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import { signToken } from "../src/lib/auth.js";

describe("Phase 5: Dispatch API Auth & Validation", () => {
  it("prevents a rider from reading another rider's offers", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "11111111-1111-1111-1111-111111111111",
        role: "rider",
        actorId: "11111111-1111-1111-1111-111111111111",
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/riders/22222222-2222-2222-2222-222222222222/offers",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error.code, "FORBIDDEN");
    } finally {
      await app.close();
    }
  });

  it("prevents a rider from accepting another rider's offer", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "11111111-1111-1111-1111-111111111111",
        role: "rider",
        actorId: "11111111-1111-1111-1111-111111111111",
      });

      const res = await app.inject({
        method: "POST",
        url: "/api/riders/22222222-2222-2222-2222-222222222222/offers/33333333-3333-3333-3333-333333333333/accept",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error.code, "FORBIDDEN");
    } finally {
      await app.close();
    }
  });

  it("rejects customer role from accessing dispatch offer endpoints", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "44444444-4444-4444-4444-444444444444",
        role: "customer",
        actorId: "44444444-4444-4444-4444-444444444444",
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/riders/22222222-2222-2222-2222-222222222222/offers",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error.code, "ROLE_FORBIDDEN");
    } finally {
      await app.close();
    }
  });

  it("exposes dispatch endpoints in OpenAPI docs", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: "/docs/json" });
      assert.equal(res.statusCode, 200);
      const spec = res.json();
      assert.ok(spec.paths["/api/riders/{id}/offers"]);
      assert.ok(spec.paths["/api/riders/{id}/offers/{offerId}/accept"]);
      assert.ok(spec.paths["/api/riders/{id}/location"]);
      assert.ok(spec.paths["/api/payments/webhook"]);
    } finally {
      await app.close();
    }
  });
});

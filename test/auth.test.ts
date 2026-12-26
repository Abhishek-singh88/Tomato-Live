import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hashPassword,
  signToken,
  verifyPassword,
  verifyToken,
} from "../src/lib/auth.js";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";

describe("Phase 1: Auth & RBAC", () => {
  it("hashes and verifies passwords with scrypt", async () => {
    const hash = await hashPassword("super-secret-123");
    assert.ok(hash.includes(":"));
    assert.equal(await verifyPassword("super-secret-123", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);
  });

  it("signs and verifies JWT payloads with role and actorId", () => {
    const token = signToken({
      sub: "user-123",
      role: "rider",
      actorId: "rider-456",
      email: "rider@tomato.local",
    });
    const decoded = verifyToken(token);
    assert.equal(decoded.sub, "user-123");
    assert.equal(decoded.role, "rider");
    assert.equal(decoded.actorId, "rider-456");
    assert.equal(decoded.email, "rider@tomato.local");
  });

  it("rejects /api/auth/me without a Bearer token with consistent error shape", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/auth/me",
      });
      assert.equal(res.statusCode, 401);
      const body = res.json();
      assert.equal(body.error.code, "MISSING_TOKEN");
      assert.ok(typeof body.error.message === "string");
    } finally {
      await app.close();
    }
  });

  it("accepts /api/auth/me with a valid JWT token", async () => {
    const app = await buildApp();
    try {
      const token = signToken({
        sub: "cust-1",
        role: "customer",
        actorId: "cust-1",
        email: "cust@tomato.local",
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), {
        id: "cust-1",
        role: "customer",
        actor_id: "cust-1",
        email: "cust@tomato.local",
      });
    } finally {
      await app.close();
    }
  });

  it("serves OpenAPI docs JSON", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/docs/json",
      });
      assert.equal(res.statusCode, 200);
      const spec = res.json();
      assert.equal(spec.info.title, "Tomato Live API");
      assert.ok(spec.paths["/api/auth/register"]);
      assert.ok(spec.paths["/api/auth/login"]);
      assert.ok(spec.paths["/api/eval/actors"]);
    } finally {
      await app.close();
    }
  });

  it("returns 404 on /api/eval/actors when ENABLE_EVAL_ACTORS is false", async () => {
    const previous = env.ENABLE_EVAL_ACTORS;
    env.ENABLE_EVAL_ACTORS = false;
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/eval/actors",
        payload: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.97, lng: 77.59 },
          rider_capacity: 2,
        },
      });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error.code, "NOT_FOUND");
    } finally {
      env.ENABLE_EVAL_ACTORS = previous;
      await app.close();
    }
  });
});

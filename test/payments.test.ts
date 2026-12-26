import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildApp } from "../src/app.js";
import {
  computeWebhookSignature,
  verifyWebhookSignature,
} from "../src/modules/payments/webhook.js";

describe("Phase 3: Payment Webhook Signature Verification", () => {
  const secret = "whsec_aiopen_r2_test";
  const rawBody = JSON.stringify({
    id: "evt_123",
    type: "payment.succeeded",
    data: { order_id: "11111111-1111-1111-1111-111111111111", amount: 250 },
  });

  it("accepts a valid HMAC-SHA256 signature within tolerance window", () => {
    const nowSec = 1_700_000_000;
    const sig = computeWebhookSignature(secret, nowSec, rawBody);
    const result = verifyWebhookSignature(`t=${nowSec},v1=${sig}`, rawBody, {
      secret,
      toleranceSeconds: 300,
      nowSeconds: nowSec + 10,
    });
    assert.equal(result.valid, true);
  });

  it("rejects forged signature", () => {
    const nowSec = 1_700_000_000;
    const forged = "0".repeat(64);
    const result = verifyWebhookSignature(`t=${nowSec},v1=${forged}`, rawBody, {
      secret,
      toleranceSeconds: 300,
      nowSeconds: nowSec,
    });
    assert.equal(result.valid, false);
    assert.equal(result.code, "INVALID_SIGNATURE");
  });

  it("rejects replayed/stale timestamp outside tolerance window", () => {
    const oldSec = 1_700_000_000;
    const sig = computeWebhookSignature(secret, oldSec, rawBody);
    const result = verifyWebhookSignature(`t=${oldSec},v1=${sig}`, rawBody, {
      secret,
      toleranceSeconds: 300,
      nowSeconds: oldSec + 600,
    });
    assert.equal(result.valid, false);
    assert.equal(result.code, "STALE_SIGNATURE");
  });

  it("rejects tampered raw body even with original signature", () => {
    const nowSec = 1_700_000_000;
    const sig = computeWebhookSignature(secret, nowSec, rawBody);
    const tampered = rawBody.replace("250", "1");
    const result = verifyWebhookSignature(`t=${nowSec},v1=${sig}`, tampered, {
      secret,
      toleranceSeconds: 300,
      nowSeconds: nowSec,
    });
    assert.equal(result.valid, false);
    assert.equal(result.code, "INVALID_SIGNATURE");
  });

  it("returns 401 on POST /api/payments/webhook when X-Signature is missing or forged", async () => {
    const app = await buildApp();
    try {
      const missingRes = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        payload: {
          id: "evt_missing",
          type: "payment.succeeded",
          data: { order_id: "11111111-1111-1111-1111-111111111111", amount: 100 },
        },
      });
      assert.equal(missingRes.statusCode, 401);
      assert.equal(missingRes.json().error.code, "MISSING_SIGNATURE");

      const forgedRes = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: {
          "x-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"a".repeat(64)}`,
        },
        payload: {
          id: "evt_forged",
          type: "payment.succeeded",
          data: { order_id: "11111111-1111-1111-1111-111111111111", amount: 100 },
        },
      });
      assert.equal(forgedRes.statusCode, 401);
      assert.equal(forgedRes.json().error.code, "INVALID_SIGNATURE");
    } finally {
      await app.close();
    }
  });
});

import crypto from "node:crypto";
import { env } from "../../config/env.js";

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(headerValue: string): ParsedSignatureHeader | null {
  if (!headerValue || typeof headerValue !== "string") return null;

  let timestamp: number | null = null;
  const signatures: string[] = [];

  const parts = headerValue.split(",");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") {
      if (!/^\d+$/.test(val)) return null;
      timestamp = Number(val);
    } else if (key === "v1" && /^[0-9a-fA-F]+$/.test(val)) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer | string
): string {
  const payload = `${timestamp}.${typeof rawBody === "string" ? rawBody : rawBody.toString("utf8")}`;
  return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export interface VerifyWebhookResult {
  valid: boolean;
  code?: string;
  message?: string;
}

export function verifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: Buffer | string,
  options?: {
    secret?: string;
    toleranceSeconds?: number;
    nowSeconds?: number;
  }
): VerifyWebhookResult {
  if (!headerValue) {
    return {
      valid: false,
      code: "MISSING_SIGNATURE",
      message: "Missing X-Signature header",
    };
  }

  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    return {
      valid: false,
      code: "MALFORMED_SIGNATURE",
      message: "Malformed X-Signature header; expected t=<unix>,v1=<hex>",
    };
  }

  const secret = options?.secret ?? env.PAYMENT_WEBHOOK_SECRET;
  const tolerance =
    options?.toleranceSeconds ?? env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (Math.abs(nowSec - parsed.timestamp) > tolerance) {
    return {
      valid: false,
      code: "STALE_SIGNATURE",
      message: "Webhook signature timestamp is outside the allowed tolerance window",
    };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, "hex");

  const matched = parsed.signatures.some((sigHex) => {
    const candidateBuf = Buffer.from(sigHex, "hex");
    if (candidateBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, candidateBuf);
  });

  if (!matched) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      message: "Webhook signature verification failed",
    };
  }

  return { valid: true };
}

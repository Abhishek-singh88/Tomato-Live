import crypto from "node:crypto";
import { promisify } from "node:util";
import jwt, { SignOptions } from "jsonwebtoken";
import { env } from "../config/env.js";

const scryptAsync = promisify(crypto.scrypt);

export type UserRole = "customer" | "restaurant" | "rider" | "admin";

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
  actorId?: string; // rider_id or restaurant_id when applicable
  email?: string;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const expected = Buffer.from(keyHex, "hex");
  const derived = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signToken(
  payload: AuthTokenPayload,
  expiresIn: SignOptions["expiresIn"] = "24h"
): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn });
}

export function verifyToken(token: string): AuthTokenPayload {
  const decoded = jwt.verify(token, env.JWT_SECRET) as jwt.JwtPayload & AuthTokenPayload;
  if (!decoded.sub || !decoded.role) {
    throw new Error("Invalid token payload");
  }
  return {
    sub: decoded.sub,
    role: decoded.role,
    actorId: decoded.actorId,
    email: decoded.email,
  };
}

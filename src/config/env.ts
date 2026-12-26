import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const boolString = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),

  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgres://tomato:tomato@localhost:5432/tomato_live"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),

  JWT_SECRET: z.string().min(8).default("dev_tomato_live_jwt_secret_change_me"),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_ACTORS: boolString.default("false"),

  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_RADIUS_METERS: z.coerce.number().int().positive().default(5000),
  DISPATCH_MAX_RADIUS_METERS: z.coerce.number().int().positive().default(15000),
  AVG_SPEED_KMH: z.coerce.number().positive().default(25),
  PICKUP_BUFFER_SECONDS: z.coerce.number().int().nonnegative().default(120),

  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
});

export type Env = z.infer<typeof envSchema>;

export const env: Env = envSchema.parse(process.env);

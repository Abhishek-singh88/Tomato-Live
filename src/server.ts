import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { closeDb, runMigrations } from "./lib/db.js";
import { closeRedis } from "./lib/redis.js";

async function start() {
  const app = await buildApp();

  try {
    await runMigrations();
    app.log.info("Database migrations applied");
  } catch (err) {
    app.log.error({ err }, "Failed to run database migrations on startup");
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down gracefully...");
    await app.close();
    await Promise.allSettled([closeDb(), closeRedis()]);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(
    `Tomato Live API listening at http://${env.HOST}:${env.PORT} (docs at /docs)`
  );
}

start().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});

import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { closeDb, runMigrations } from "./lib/db.js";
import { closeRedis } from "./lib/redis.js";
import {
  enqueueDispatchOrder,
  startDispatchWorker,
  stopDispatchWorker,
} from "./modules/dispatch/queue.js";
import { sweepOfflineRiders } from "./modules/locations/service.js";
import { registerOrderReadyHook } from "./modules/orders/service.js";

async function start() {
  const app = await buildApp();

  try {
    await runMigrations();
    app.log.info("Database migrations applied");
  } catch (err) {
    app.log.error({ err }, "Failed to run database migrations on startup");
    process.exit(1);
  }

  // Decouple dispatch from HTTP requests: READY orders enqueue an async BullMQ job
  registerOrderReadyHook(async (orderId) => {
    await enqueueDispatchOrder(orderId);
  });

  startDispatchWorker();
  app.log.info("Async dispatch worker started");

  // Periodically mark riders silent for >60s as offline
  const offlineSweepTimer = setInterval(() => {
    void sweepOfflineRiders().catch((err) => {
      app.log.warn({ err }, "Offline rider sweep failed");
    });
  }, 15_000);
  offlineSweepTimer.unref();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down gracefully...");
    clearInterval(offlineSweepTimer);
    await app.close();
    await Promise.allSettled([stopDispatchWorker(), closeDb(), closeRedis()]);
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

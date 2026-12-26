import { closeDb, runMigrations } from "../lib/db.js";

async function main() {
  console.log("Running Tomato Live database migrations...");
  await runMigrations();
  console.log("Migrations complete.");
}

main()
  .catch((err) => {
    console.error("Migration failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });

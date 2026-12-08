import app from "./app";
import { logger } from "./lib/logger";
import { initializeAdmin } from "./lib/auth";
import { applyDatabaseMigrations } from "./lib/db-migrations";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startWorker, stopWorker } from "./lib/worker";
import { startScheduledWorker, stopScheduledWorker } from "./lib/scheduled-worker";
import { stopTranslationEngine } from "./lib/argos-translation";
import { pool, safeError } from "./lib/store";
import { bootstrapTranslationEnabledOnce } from "./lib/translation-bootstrap";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

if (process.env.MZ_AUTO_MIGRATE === "true") {
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../lib/db/drizzle",
  );
  logger.info("Applying PostgreSQL migrations before admin initialization");
  await applyDatabaseMigrations(migrationsFolder);
  logger.info("PostgreSQL migrations applied; required tables verified");
}
await initializeAdmin();
if (process.env.ARGOS_ENABLE_TRANSLATION_ON_START === "true") {
  try {
    const enabled = await bootstrapTranslationEnabledOnce(
      query => pool.query(query),
      true,
    );
    logger.info({ enabled }, "Applied one-time Argos translation activation");
  } catch (error) {
    logger.error({ message: safeError(error) }, "Could not apply one-time Argos translation activation");
  }
}
const server = app.listen(port, "0.0.0.0", (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  server.requestTimeout = 120_000;
  server.headersTimeout = 120_000;
  server.setTimeout(120_000);
  logger.info({ port }, "Server listening");
  startWorker();
  startScheduledWorker();
});
const shutdown = () => {
  void Promise.allSettled([stopWorker(), stopScheduledWorker(), stopTranslationEngine()])
    .finally(() => server.close(() => process.exit(0)));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

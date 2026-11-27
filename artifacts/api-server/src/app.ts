import express, { type Express } from "express";
import helmet from "helmet";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import router from "./routes";
import { createHttpLogger } from "./lib/http-logger";

const app: Express = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));

app.use(createHttpLogger());
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

if (process.env["SERVE_WEB_UI"] === "true") {
  const webRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../mz-telegram/dist/public",
  );
  const indexFile = path.join(webRoot, "index.html");

  if (!existsSync(indexFile)) {
    throw new Error(
      `Built web app was not found at ${webRoot}. Run the frontend build before starting the combined service.`,
    );
  }

  app.use(express.static(webRoot, { index: false, maxAge: "1h" }));
  app.use((req, res, next) => {
    if (
      (req.method !== "GET" && req.method !== "HEAD") ||
      req.path === "/api" ||
      req.path.startsWith("/api/") ||
      !req.accepts("html")
    ) {
      next();
      return;
    }

    res.sendFile(indexFile, (error) => {
      if (error) next(error);
    });
  });
}

export default app;

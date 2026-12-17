import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import mongoose from "mongoose";
import { config } from "./config.js";
import { tokensEnabled } from "./db.js";
import { cleanupResults } from "./results.js";
import routes from "./routes/index.js";
import v1Routes from "./v1/routes.js";
import adminRoutes from "./admin/routes.js";

export function createApp() {
  cleanupResults();
  setInterval(cleanupResults, 60 * 60 * 1000).unref();

  const app = express();
  app.set("trust proxy", 1); // behind nginx: use X-Forwarded-For for req.ip
  app.disable("x-powered-by");
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" }, contentSecurityPolicy: { directives: { ...helmet.contentSecurityPolicy.getDefaultDirectives(), "img-src": ["'self'", "data:", "https:"], "media-src": ["'self'", "https:", "blob:", ...(config.video.origin ? [config.video.origin] : [])] } } }));
  app.use(cors({ origin: config.corsOrigin === "*" ? true : config.corsOrigin.split(","), methods: ["GET", "POST", "PUT", "DELETE"] }));
  app.use(compression());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Preview images: public/templates/<file> (served here unless CDN_BASE_URL points elsewhere).
  app.use(express.static(config.publicDir, { maxAge: "1h" }));

  app.get("/health", (req, res) => {
    const ok = !tokensEnabled() || mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "unavailable" });
  });

  app.use("/api", routes);
  app.use("/v1", v1Routes);
  app.use("/admin/api", adminRoutes);
  app.get("/admin", (req, res) => res.redirect("/admin/index.html"));

  app.use((req, res) => {
    res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || (err.type === "entity.parse.failed" ? 400 : 500);
    if (status === 500) console.error("Error:", err);
    // Generation routes answer {success:false,error:"..."}, catalog routes {error:{code,message}}.
    const generation = req.method !== "GET";
    const message = status === 500 ? "Internal server error" : err.message;
    res.status(status).json(
      generation
        ? { success: false, error: message, ...(err.code ? { code: err.code } : {}) }
        : { error: { code: err.code || "ERROR", message } }
    );
  });

  return app;
}

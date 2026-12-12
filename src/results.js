import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { config } from "./config.js";

const TTL_MS = 24 * 60 * 60 * 1000;

/** Public base URL: CDN_BASE_URL, or this server (behind nginx: X-Forwarded-Proto + Host). */
export const baseUrlFor = (req) =>
  config.cdnBase || `${(req.get("x-forwarded-proto") || req.protocol).split(",")[0]}://${req.get("host")}`;

/** Saves a base64 result (Age & Gender Swap returns base64, not a URL) and returns its public URL. */
export async function saveBase64Result(base64, base) {
  const clean = base64.replace(/^data:image\/\w+;base64,/, "");
  const buf = Buffer.from(clean, "base64");
  const ext = buf[0] === 0x89 ? "png" : "jpg";
  fs.mkdirSync(config.resultsDir, { recursive: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  await fs.promises.writeFile(path.join(config.resultsDir, name), buf);
  return `${base}/results/${name}`;
}

/** Deletes saved results older than 24h (same lifetime as AILab's own result URLs). */
export async function cleanupResults() {
  try {
    for (const f of await fs.promises.readdir(config.resultsDir)) {
      const p = path.join(config.resultsDir, f);
      const st = await fs.promises.stat(p);
      if (Date.now() - st.mtimeMs > TTL_MS) await fs.promises.unlink(p);
    }
  } catch { /* directory not created yet */ }
}

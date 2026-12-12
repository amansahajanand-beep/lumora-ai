import crypto from "node:crypto";
import ApiUser from "../models/ApiUser.js";
import { ApiError } from "../errors.js";

// Key format: lumo_<8 hex id>_<48 hex secret>
const KEY = /^lumo_([a-f0-9]{8})_([a-f0-9]{48})$/;
const hash = (secret) => crypto.createHash("sha256").update(secret).digest("hex");

/** Returns { key, key_id, secret_hash }. `key` is shown to the owner once and never stored. */
export function newKey() {
  const key_id = crypto.randomBytes(4).toString("hex");
  const secret = crypto.randomBytes(24).toString("hex");
  return { key: `lumo_${key_id}_${secret}`, key_id, secret_hash: hash(secret) };
}

/** Express middleware: X-API-Key -> req.apiUser. */
export async function requireApiKey(req, res, next) {
  try {
    const m = KEY.exec(String(req.get("x-api-key") || "").trim());
    const user = m && (await ApiUser.findOne({ key_id: m[1] }));
    const ok = user && crypto.timingSafeEqual(Buffer.from(hash(m[2])), Buffer.from(user.secret_hash));
    if (!ok) throw new ApiError(401, "Missing or invalid X-API-Key", "INVALID_API_KEY");
    if (!user.active) throw new ApiError(403, "This API key is disabled", "KEY_DISABLED");
    req.apiUser = user;
    ApiUser.updateOne({ _id: user._id }, { $inc: { requests: 1 }, $set: { last_used_at: new Date() } }).catch(() => {});
    return next();
  } catch (e) {
    return next(e);
  }
}

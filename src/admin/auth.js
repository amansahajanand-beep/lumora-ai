import crypto from "node:crypto";
import { config } from "../config.js";
import { ApiError } from "../errors.js";

const TTL_MS = 12 * 60 * 60 * 1000;
const sign = (payload) => crypto.createHmac("sha256", config.admin.secret).update(payload).digest("base64url");
const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function login(password) {
  if (!config.admin.password) throw new ApiError(503, "Admin dashboard is disabled (set ADMIN_PASSWORD)", "ADMIN_DISABLED");
  if (typeof password !== "string" || !same(password, config.admin.password)) throw new ApiError(401, "Wrong password", "BAD_PASSWORD");
  const exp = String(Date.now() + TTL_MS);
  return `${exp}.${sign(exp)}`;
}

export function requireAdmin(req, res, next) {
  if (!config.admin.password) return next(new ApiError(503, "Admin dashboard is disabled (set ADMIN_PASSWORD)", "ADMIN_DISABLED"));
  const [exp, sig] = (req.get("authorization") || "").replace(/^Bearer /i, "").split(".");
  if (!exp || !sig || !same(sig, sign(exp)) || Number(exp) < Date.now()) {
    return next(new ApiError(401, "Login required", "UNAUTHORIZED"));
  }
  return next();
}

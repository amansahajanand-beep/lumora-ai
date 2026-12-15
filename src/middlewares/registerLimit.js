import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { config } from "../config.js";
import { tokensEnabled } from "../db.js";
import { ApiError } from "../errors.js";
import * as usage from "../usage.js";

/**
 * POST /api/register-device: per IP, at most REGISTER_RATE_LIMIT_PER_MIN requests a minute that would
 * create a NEW device. Devices that already exist (the app checking its balance) are never limited,
 * so users sharing a mobile-network IP are not blocked. 0 turns it off.
 */
export const registerLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: () => config.registerRateLimit || 1,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip, 56) : "unknown"), // same /56 grouping as usage.networkKey
  skip: async (req) => {
    if (!config.registerRateLimit || !tokensEnabled()) return true;
    const deviceId = usage.normalizeDeviceId(req.body?.device_id);
    if (!deviceId) return true; // invalid body: the controller answers 400
    try {
      return await usage.deviceExists(deviceId);
    } catch {
      return true; // database problem: never block because of the limiter
    }
  },
  handler: (req, res, next) => {
    console.warn(`register-device rate limit hit (net ${usage.networkKey(req.ip) || "unknown"})`);
    next(new ApiError(429, "Too many new devices from this network. Please try again in a minute.", "RATE_LIMITED"));
  },
});

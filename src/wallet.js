import crypto from "node:crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { config } from "./config.js";
import { tokensEnabled } from "./db.js";
import { ApiError } from "./errors.js";
import CoinTransaction from "./models/CoinTransaction.js";
import Usage from "./models/Usage.js";
import { normalizeDeviceId } from "./usage.js";

export const WALLET_REASON = "App coin update";
const WINDOW_MS = 24 * 3600 * 1000;
const ABSOLUTE_MAX = 1_000_000_000; // even with "no limit", never an absurd number
const KEY_ID = /^[A-Za-z0-9._:-]{8,64}$/;

const same = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

/** X-API-Key must equal WALLET_API_KEY. No key in the environment = the endpoint is off. */
export function requireWalletKey(req, res, next) {
  if (!config.wallet.apiKey) return next(new ApiError(503, "Coin update API is not enabled on this server", "WALLET_DISABLED"));
  if (!same(req.get("x-api-key") || "", config.wallet.apiKey)) return next(new ApiError(401, "Missing or invalid X-API-Key", "INVALID_API_KEY"));
  return next();
}

export const walletLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip, 56) : "unknown"),
  handler: (req, res, next) => next(new ApiError(429, "Too many requests", "RATE_LIMITED")),
});

/**
 * POST /api/v1/wallet/coins  { user_id: "<device_id>", coins: 100 }  (header Idempotency-Key optional)
 * Adds coins to an EXISTING device. Limits: WALLET_MAX_PER_REQUEST per call, WALLET_MAX_PER_DAY per device
 * per rolling 24 h (0 = no limit). The history row is written first (pending), then the balance changes atomically.
 */
export async function addCoins(req, res) {
  if (!tokensEnabled()) throw new ApiError(503, "Token balances are not enabled on this server", "TOKENS_DISABLED");
  const b = req.body || {};
  const id = normalizeDeviceId(b.user_id ?? b.device_id);
  if (!id) throw new ApiError(400, "user_id is required and must be 1-128 chars [A-Za-z0-9._:-]", "DEVICE_ID_INVALID");
  const coins = b.coins;
  if (typeof coins !== "number" || !Number.isSafeInteger(coins) || coins < 1 || coins > ABSOLUTE_MAX) throw new ApiError(400, `coins must be a whole number from 1 to ${ABSOLUTE_MAX}`, "VALIDATION_ERROR");
  const { maxPerRequest, maxPerDay } = config.wallet;
  if (maxPerRequest && coins > maxPerRequest) throw new ApiError(400, `coins must be at most ${maxPerRequest} per request`, "COINS_TOO_MANY");

  const rawKey = req.get("idempotency-key");
  if (rawKey !== undefined && !KEY_ID.test(rawKey.trim())) throw new ApiError(400, "Idempotency-Key must be 8-64 chars [A-Za-z0-9._:-]", "VALIDATION_ERROR");
  const requestId = rawKey === undefined ? undefined : `app_${rawKey.trim()}`;

  if (!(await Usage.exists({ device_id: id }))) throw new ApiError(404, "Device not found", "DEVICE_NOT_FOUND");

  let tx;
  try {
    tx = await CoinTransaction.create({ device_id: id, amount: coins, reason: WALLET_REASON, by: "app", ip: req.ip || "", status: "pending", ...(requestId ? { request_id: requestId } : {}) });
  } catch (e) {
    if (e.code !== 11000) throw e;
    const first = await CoinTransaction.findOne({ request_id: requestId }).lean();
    if (!first || first.device_id !== id || first.amount !== coins) throw new ApiError(409, "This Idempotency-Key was already used for a different request", "DUPLICATE_REQUEST");
    if (first.status === "failed") throw new ApiError(409, first.error || "The first try with this Idempotency-Key failed; use a new key", "DUPLICATE_REQUEST");
    const d = await Usage.findOne({ device_id: id }, { tokens: 1 }).lean();
    return res.json({ success: true, duplicate: true, tokens: d?.tokens ?? null });
  }

  const fail = (msg) => CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "failed", error: msg } }).catch(() => {});

  // Daily cap: pending + applied in the last 24 h, this request included. Concurrent requests see each other's
  // pending rows, so together they can never pass the cap (at worst both are refused).
  const since = new Date(Date.now() - WINDOW_MS);
  const [agg] = maxPerDay === Infinity ? [] : await CoinTransaction.aggregate([
    { $match: { device_id: id, reason: WALLET_REASON, status: { $in: ["pending", "applied"] }, createdAt: { $gte: since } } },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]).catch(async (e) => { await fail("database error"); throw e; });
  if (maxPerDay && (agg?.total ?? 0) > maxPerDay) {
    await fail("daily limit reached");
    throw new ApiError(429, `Daily limit reached: at most ${maxPerDay} coins per device in 24 hours`, "DAILY_LIMIT");
  }

  let doc;
  try {
    doc = await Usage.findOneAndUpdate({ device_id: id }, { $inc: { tokens: coins } }, { returnDocument: "after", lean: true });
  } catch (e) {
    await fail("database error");
    throw e;
  }
  if (!doc) {
    await fail("Device not found");
    throw new ApiError(404, "Device not found", "DEVICE_NOT_FOUND");
  }
  await CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "applied", balance_before: doc.tokens - coins, balance_after: doc.tokens } })
    .catch((e) => console.error("Coin history update failed (balance WAS changed):", e.message));
  console.log(`App coins: +${coins} to device ${id} -> ${doc.tokens}`);
  res.json({ success: true, tokens: doc.tokens });
}

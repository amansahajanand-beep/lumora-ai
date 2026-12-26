import { config } from "../config.js";
import { ApiError } from "../errors.js";
import AdSettings from "../models/AdSettings.js";
import CoinTransaction from "../models/CoinTransaction.js";
import Usage from "../models/Usage.js";
import { normalizeDeviceId } from "../usage.js";
import { verifySsv } from "./ssv.js";

export const REWARD_REASON = "Rewarded ad";
const WINDOW_MS = 24 * 3600 * 1000;
const DEFAULTS = () => ({ enabled: true, coins_per_reward: config.adRewardCoins, daily_limit: config.adDailyLimit });

export async function getSettings() {
  const doc = await AdSettings.findOne({ key: "rewards" }).lean();
  return { ...DEFAULTS(), ...(doc ? { enabled: doc.enabled, coins_per_reward: doc.coins_per_reward, daily_limit: doc.daily_limit } : {}) };
}

export async function saveSettings(body) {
  const out = {};
  if (body.enabled !== undefined) out.enabled = body.enabled === true || body.enabled === "true";
  for (const [k, max] of [["coins_per_reward", 100000], ["daily_limit", 1000]]) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new ApiError(400, `${k} must be a whole number from 1 to ${max}`, "VALIDATION_ERROR");
    out[k] = n;
  }
  await AdSettings.updateOne({ key: "rewards" }, { $set: out, $setOnInsert: { key: "rewards" } }, { upsert: true });
  return getSettings();
}

const usedInWindow = (deviceId) =>
  CoinTransaction.countDocuments({ device_id: deviceId, reason: REWARD_REASON, status: { $in: ["pending", "applied"] }, createdAt: { $gte: new Date(Date.now() - WINDOW_MS) } });

/** GET /api/ads/reward-config?device_id=  ->  what the app shows ("Watch ad, get 10 coins (3 left today)"). */
export async function rewardConfig(req, res) {
  const s = await getSettings();
  const deviceId = normalizeDeviceId(req.query.device_id);
  const used = deviceId ? await usedInWindow(deviceId) : 0;
  res.json({ success: true, enabled: s.enabled, coins_per_reward: s.coins_per_reward, daily_limit: s.daily_limit, used_today: used, remaining_today: Math.max(0, s.daily_limit - used) });
}

/**
 * GET /api/ads/reward  - the AdMob SSV callback (called by Google, not by the app).
 * Always answers 200 for a correctly signed call (Google retries on errors); `rewarded` says what happened.
 */
export async function adReward(req, res) {
  const raw = req.originalUrl.split("?")[1] || "";
  if (!(await verifySsv(raw))) throw new ApiError(400, "Invalid signature", "INVALID_SIGNATURE");

  const deviceId = normalizeDeviceId(req.query.user_id);
  const transactionId = typeof req.query.transaction_id === "string" ? req.query.transaction_id.trim() : "";
  if (!deviceId || !/^[A-Za-z0-9._-]{6,100}$/.test(transactionId)) throw new ApiError(400, "user_id or transaction_id is invalid", "VALIDATION_ERROR");

  const s = await getSettings();
  if (!s.enabled) return res.json({ success: true, rewarded: false, reason: "disabled" });
  if (!(await Usage.exists({ device_id: deviceId }))) return res.json({ success: true, rewarded: false, reason: "unknown_device" });

  let tx;
  try {
    // One row per ad (unique request_id): the same transaction_id never pays twice.
    tx = await CoinTransaction.create({ device_id: deviceId, amount: s.coins_per_reward, reason: REWARD_REASON, by: "ad", status: "pending", request_id: `ad_${transactionId}` });
  } catch (e) {
    if (e.code === 11000) return res.json({ success: true, rewarded: false, reason: "duplicate" });
    throw e;
  }

  const fail = async (reason) => {
    await CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "failed", error: reason } });
    return res.json({ success: true, rewarded: false, reason });
  };
  if ((await usedInWindow(deviceId)) > s.daily_limit) return fail("daily_limit");

  const doc = await Usage.findOneAndUpdate({ device_id: deviceId }, { $inc: { tokens: s.coins_per_reward } }, { returnDocument: "after", lean: true });
  if (!doc) return fail("unknown_device");
  await CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "applied", balance_before: doc.tokens - s.coins_per_reward, balance_after: doc.tokens } })
    .catch((e) => console.error("Ad reward history update failed (balance WAS changed):", e.message));
  console.log(`Ad reward: +${s.coins_per_reward} to device ${deviceId} -> ${doc.tokens}`);
  return res.json({ success: true, rewarded: true, coins: s.coins_per_reward });
}

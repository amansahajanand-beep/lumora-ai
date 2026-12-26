import { Router } from "express";
import CoinTransaction from "../models/CoinTransaction.js";
import { getSettings, saveSettings, REWARD_REASON } from "../ads/rewards.js";

/** Admin: rewarded-ad settings (coins per ad, ads per day per device) and the latest rewards paid. */
const router = Router();

router.get("/rewards/settings", async (req, res) => res.json({ data: await getSettings() }));

router.put("/rewards/settings", async (req, res) => res.json({ success: true, data: await saveSettings(req.body || {}) }));

router.get("/rewards/history", async (req, res) => {
  const n = Number(req.query.limit);
  const list = await CoinTransaction.find({ reason: REWARD_REASON }).sort({ createdAt: -1 }).limit(Number.isInteger(n) && n >= 1 ? Math.min(n, 200) : 50).lean();
  res.json({ data: list.map((t) => ({
    id: String(t._id), device_id: t.device_id, amount: t.amount, balance_before: t.balance_before ?? null, balance_after: t.balance_after ?? null,
    reason: t.reason, by: t.by || "", status: t.status, ...(t.error ? { error: t.error } : {}), created_at: t.createdAt,
  })) });
});

export default router;

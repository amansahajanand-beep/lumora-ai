import { Router } from "express";
import { ApiError } from "../errors.js";
import Usage from "../models/Usage.js";
import CoinTransaction from "../models/CoinTransaction.js";
import { normalizeDeviceId } from "../usage.js";

/**
 * Admin: look up app devices and give / take coins, with a history of every change.
 * Mounted inside the admin router, so every route here needs the admin login.
 */
const router = Router();

export const MAX_ADJUST = 100000; // one change can move at most this many coins
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const str = (v) => (typeof v === "string" ? v.trim() : "");
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const limitOf = (v, def, max) => {
  const n = Number(v ?? def);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : def;
};

const deviceOut = (d) => ({
  device_id: d.device_id, tokens: d.tokens, platform: d.platform || "", app_version: d.app_version || "",
  welcome_tokens_granted: d.welcome_tokens_granted ?? null, created_at: d.createdAt || null, last_used_at: d.last_used_at || null,
});
const txOut = (t) => ({
  id: String(t._id), device_id: t.device_id, amount: t.amount, balance_before: t.balance_before ?? null,
  balance_after: t.balance_after ?? null, reason: t.reason, by: t.by || "", status: t.status,
  ...(t.error ? { error: t.error } : {}), created_at: t.createdAt,
});
const deviceParam = (req) => {
  const id = normalizeDeviceId(req.params.id);
  if (!id) throw new ApiError(400, "Invalid device_id", "DEVICE_ID_INVALID");
  return id;
};

// GET /devices?q=<start of device_id>&limit=50 -> newest devices (or matches)
router.get("/devices", async (req, res) => {
  const q = str(req.query.q).slice(0, 128);
  // prefix match (case-sensitive) so MongoDB can use the device_id index
  const filter = q ? { device_id: { $regex: "^" + escapeRegex(q) } } : {};
  const list = await Usage.find(filter).sort({ createdAt: -1 }).limit(limitOf(req.query.limit, 50, 200)).lean();
  res.json({ data: list.map(deviceOut) });
});

// GET /devices/:id -> the device and its latest coin changes
router.get("/devices/:id", async (req, res) => {
  const id = deviceParam(req);
  const d = await Usage.findOne({ device_id: id }).lean();
  if (!d) throw new ApiError(404, "Device not found", "DEVICE_NOT_FOUND");
  const history = await CoinTransaction.find({ device_id: id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ data: deviceOut(d), history: history.map(txOut) });
});

// GET /coin-transactions?limit=50 -> latest coin changes of all devices
router.get("/coin-transactions", async (req, res) => {
  const list = await CoinTransaction.find().sort({ createdAt: -1 }).limit(limitOf(req.query.limit, 50, 500)).lean();
  res.json({ data: list.map(txOut) });
});

/**
 * POST /devices/:id/coins { amount: 30 | -30, reason, by?, request_id? }
 * The history row is written FIRST (pending), then the balance changes atomically, then the row is
 * marked applied (or failed). So no balance change ever happens without a record, the balance never
 * goes below 0, and the same request_id is applied only once.
 */
router.post("/devices/:id/coins", async (req, res) => {
  const id = deviceParam(req);
  const b = req.body || {};
  const amount = Number(b.amount);
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_ADJUST) {
    throw new ApiError(400, `amount must be a whole number, not 0, between -${MAX_ADJUST} and ${MAX_ADJUST}`, "VALIDATION_ERROR");
  }
  const reason = str(b.reason);
  if (reason.length < 3 || reason.length > 200) throw new ApiError(400, "reason is required (3-200 characters)", "VALIDATION_ERROR");
  const by = str(b.by).slice(0, 60);
  const requestId = b.request_id === undefined || b.request_id === "" ? undefined : str(b.request_id);
  if (requestId !== undefined && !REQUEST_ID.test(requestId)) throw new ApiError(400, "request_id is invalid", "VALIDATION_ERROR");

  if (!(await Usage.exists({ device_id: id }))) throw new ApiError(404, "Device not found", "DEVICE_NOT_FOUND");

  let tx;
  try {
    tx = await CoinTransaction.create({ device_id: id, amount, reason, by, ip: req.ip || "", status: "pending", ...(requestId ? { request_id: requestId } : {}) });
  } catch (e) {
    if (e.code !== 11000) throw e;
    // Same request_id again (double click / retry): answer with the first result, change nothing.
    const first = await CoinTransaction.findOne({ request_id: requestId }).lean();
    if (!first || first.device_id !== id || first.amount !== amount) {
      throw new ApiError(409, "This request_id was already used for a different change", "DUPLICATE_REQUEST");
    }
    const d = await Usage.findOne({ device_id: id }, { tokens: 1 }).lean();
    return res.json({ success: true, duplicate: true, tokens: d?.tokens ?? null, transaction: txOut(first) });
  }

  let doc;
  try {
    doc = await Usage.findOneAndUpdate(
      { device_id: id, ...(amount < 0 ? { tokens: { $gte: -amount } } : {}) },
      { $inc: { tokens: amount } },
      { returnDocument: "after", lean: true }
    );
  } catch (e) {
    await CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "failed", error: "database error" } }).catch(() => {});
    throw e;
  }

  if (!doc) {
    const cur = await Usage.findOne({ device_id: id }, { tokens: 1 }).lean();
    const msg = cur ? `Balance too low: the device has ${cur.tokens} coins` : "Device not found";
    await CoinTransaction.updateOne({ _id: tx._id }, { $set: { status: "failed", error: msg, ...(cur ? { balance_before: cur.tokens, balance_after: cur.tokens } : {}) } });
    throw new ApiError(cur ? 400 : 404, msg, cur ? "INSUFFICIENT_BALANCE" : "DEVICE_NOT_FOUND");
  }

  const saved = await CoinTransaction.findOneAndUpdate(
    { _id: tx._id },
    { $set: { status: "applied", balance_before: doc.tokens - amount, balance_after: doc.tokens } },
    { returnDocument: "after", lean: true }
  ).catch((e) => { console.error("Coin history update failed (balance WAS changed):", e.message); return null; });
  console.log(`Admin coins: ${amount > 0 ? "+" : ""}${amount} to device ${id} -> ${doc.tokens} (${reason}${by ? ", by " + by : ""})`);

  res.json({ success: true, tokens: doc.tokens, transaction: txOut(saved || { ...tx.toObject(), status: "applied", balance_before: doc.tokens - amount, balance_after: doc.tokens }) });
});

export default router;

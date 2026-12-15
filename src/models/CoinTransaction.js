import mongoose from "mongoose";

/**
 * Every manual coin change made by an admin (history / audit log).
 * status: "pending" while it is being applied, "applied" when the balance changed, "failed" when it did not.
 */
const coinTransactionSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true },
    amount: { type: Number, required: true }, // + added, - removed
    balance_before: Number,
    balance_after: Number,
    reason: { type: String, required: true },
    by: { type: String, default: "" }, // admin name typed in the dashboard (optional)
    ip: { type: String, default: "" }, // where the admin request came from
    status: { type: String, enum: ["pending", "applied", "failed"], required: true },
    error: String,
    // Sent by the dashboard once per click: a double click or a retry never adds the coins twice.
    request_id: String,
  },
  { timestamps: true, versionKey: false }
);
coinTransactionSchema.index({ device_id: 1, createdAt: -1 });
coinTransactionSchema.index({ createdAt: -1 });
coinTransactionSchema.index({ request_id: 1 }, { unique: true, partialFilterExpression: { request_id: { $type: "string" } } });

export default mongoose.models.CoinTransaction || mongoose.model("CoinTransaction", coinTransactionSchema);

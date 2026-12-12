import mongoose from "mongoose";

// An external platform that calls /v1 with X-API-Key. Only a hash of the secret is stored.
const schema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    key_id: { type: String, required: true, unique: true },
    secret_hash: { type: String, required: true },
    credits: { type: Number, required: true, min: 0, default: 0 }, // spent as template cost_coins
    active: { type: Boolean, default: true },
    requests: { type: Number, default: 0 },
    last_used_at: Date,
  },
  { timestamps: true }
);

export default mongoose.models.ApiUser || mongoose.model("ApiUser", schema);

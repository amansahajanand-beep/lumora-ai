import mongoose from "mongoose";

/** Rewarded-ad settings, one document (key "rewards"), edited in the admin dashboard. */
const schema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    enabled: { type: Boolean, default: true },
    coins_per_reward: { type: Number, default: 10 }, // coins one finished ad gives
    daily_limit: { type: Number, default: 5 }, // finished ads that pay out per device per rolling 24 h
  },
  { timestamps: true, versionKey: false }
);

export default mongoose.models.AdSettings || mongoose.model("AdSettings", schema);

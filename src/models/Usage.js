import mongoose from "mongoose";

const usageSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true },
    tokens: { type: Number, required: true, min: 0 },
    welcome_tokens_granted: Number,
    welcome_granted_at: Date,
    last_used_at: Date,
    platform: { type: String, enum: ["android", "ios"] },
    app_version: String,
  },
  { timestamps: true }
);

usageSchema.index({ createdAt: -1 }); // admin: newest devices first

export default mongoose.models.Usage || mongoose.model("Usage", usageSchema);

import mongoose from "mongoose";

// One /v1 generation. Deleted automatically after 7 days.
const schema = new mongoose.Schema(
  {
    task_id: { type: String, required: true, unique: true },
    key_id: { type: String, required: true },
    category: String,
    template: String,
    cost: { type: Number, default: 0 },
    status: { type: String, enum: ["processing", "succeeded", "failed"], default: "processing" },
    image: String,
    video: String,
    error: String,
    error_code: String,
    createdAt: { type: Date, default: Date.now, expires: 7 * 24 * 60 * 60 },
  },
  { minimize: false }
);

export default mongoose.models.ApiTask || mongoose.model("ApiTask", schema);

import mongoose from "mongoose";

/**
 * One Mytrend video generation requested by an app device (new collection "videotasks").
 * Photos are never stored here: they are sent to Mytrend and the temporary upload is deleted.
 * `charged` / `refunded` make the coin handling auditable: a task is refunded at most once.
 */
const schema = new mongoose.Schema(
  {
    task_id: { type: String, required: true, unique: true },
    device_id: { type: String, required: true },
    request_id: String, // optional client idempotency key: the same (device, request_id) never charges twice
    template: { type: String, required: true }, // local template slug
    remote_category: String,
    remote_template: String,
    faces: { type: Number, default: 1 },
    cost: { type: Number, default: 0 },
    charged: { type: Boolean, default: false },
    refunded: { type: Boolean, default: false }, // the refund was claimed (exactly once)
    refund_done: { type: Boolean, default: false }, // the coins are back on the device
    status: { type: String, enum: ["queued", "processing", "completed", "failed"], default: "queued" },
    stage: { type: String, default: "" }, // "", "storing"
    progress: { type: Number, default: 0 },
    message: { type: String, default: "" },
    upstream_task_id: String, // Mytrend's task id
    attempts: { type: Number, default: 0 }, // upstream start attempts
    consent: { type: mongoose.Schema.Types.Mixed, default: {} }, // booleans + time; never the photo
    video_key: String, // where our copy lives (Spaces key or local file name)
    video_url: String, // our permanent URL (never the short-lived Mytrend link)
    video_bytes: Number,
    error_code: String,
    error_category: String, // "photo" | "service" | "storage" | "timeout" | "server"
    error_message: String,
    can_retry: { type: Boolean, default: false },
    completed_at: Date,
  },
  { timestamps: true, minimize: false }
);

schema.index({ device_id: 1, createdAt: -1 });
schema.index({ status: 1, updatedAt: 1 });
schema.index({ upstream_task_id: 1 }, { sparse: true });
schema.index({ device_id: 1, request_id: 1 }, { unique: true, partialFilterExpression: { request_id: { $type: "string" } } });

export default mongoose.models.VideoTask || mongoose.model("VideoTask", schema);

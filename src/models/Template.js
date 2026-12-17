import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    tagline: { type: String, default: "" },
    category: { type: String, required: true, index: true }, // Category.slug
    feature: { type: String, required: true }, // id of an engine in src/ailab/features.js
    options: { type: mongoose.Schema.Types.Mixed, default: {} }, // preset form fields sent to the engine
    cost_coins: { type: Number, required: true, min: 0, default: 10 },
    preview_url: { type: String, default: "" }, // path like /templates/<slug>.jpg
    gender: { type: String, default: "all" },
    min_people: { type: Number, default: 1 },
    aspect_ratio: { type: String, default: "9:16" },
    // Mytrend video templates only (optional: AILab templates never set them)
    duration_s: { type: Number, default: undefined },
    width: { type: Number, default: undefined },
    height: { type: Number, default: undefined },
    slot_labels: { type: [String], default: undefined }, // names of the photo slots, e.g. ["Person on the left", "Person on the right"]
    preview_copy: { type: String, default: undefined }, // our own https copy of the Mytrend preview video, once made (internal)
    // Mytrend video templates only (optional: AILab templates never set them)
    duration_s: { type: Number, default: undefined },
    width: { type: Number, default: undefined },
    height: { type: Number, default: undefined },
    slot_labels: { type: [String], default: undefined }, // names of the photo slots, e.g. ["Person on the left", "Person on the right"]
    preview_copy: { type: String, default: undefined }, // our own https copy of the Mytrend preview video, once made (internal)
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, minimize: false }
);

export default mongoose.models.Template || mongoose.model("Template", schema);

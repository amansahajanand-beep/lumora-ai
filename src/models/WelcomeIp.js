import mongoose from "mongoose";

/**
 * How many new devices got welcome tokens from one network (IP) in the current window.
 * The IP is stored only as a salted hash and the document deletes itself when the window ends (TTL).
 */
const welcomeIpSchema = new mongoose.Schema(
  {
    ip_hash: { type: String, required: true, unique: true },
    count: { type: Number, required: true, default: 0 },
    expire_at: { type: Date, required: true, index: { expires: 0 } },
  },
  { versionKey: false }
);

export default mongoose.models.WelcomeIp || mongoose.model("WelcomeIp", welcomeIpSchema);

import { tokensEnabled } from "../db.js";
import * as usage from "../usage.js";

/**
 * Charges tokens for one generation, keyed by body.device_id (runs after loadTemplate and the multer upload so
 * multipart fields are parsed). The charge is atomic; if the generation fails (HTTP >= 400 or
 * {success:false}) the tokens are refunded. A new device_id is registered first (welcome tokens).
 */
export const spendTokens = async (req, res, next) => {
  try {
    const cost = req.template.cost_coins; // set in the dashboard
    if (cost === 0 || !tokensEnabled()) return next();

    const raw = req.body?.device_id;
    if (typeof raw !== "string" || !raw.trim()) {
      return res.status(400).json({ success: false, error: "device_id is required", code: "DEVICE_ID_REQUIRED" });
    }
    const deviceId = usage.normalizeDeviceId(raw);
    if (!deviceId) {
      return res.status(400).json({ success: false, error: "device_id is invalid", code: "DEVICE_ID_INVALID" });
    }

    await usage.registerDevice(deviceId, usage.deviceMetadata(req.body), req.ip);
    const remaining = await usage.spendTokens(deviceId, cost);

    if (remaining === null) {
      const { tokens } = await usage.registerDevice(deviceId);
      return res.status(402).json({
        success: false,
        error: "Not enough tokens. Please buy more tokens to continue.",
        code: "INSUFFICIENT_TOKENS",
        tokens,
        required: cost,
      });
    }

    // Add the balance to the response, and refund when the generation fails.
    let refunded = false;
    const json = res.json.bind(res);
    res.json = (body) => {
      const failed = res.statusCode >= 400 || body?.success === false;
      if (failed && !refunded) {
        refunded = true;
        usage.refundTokens(deviceId, cost).catch((e) => console.error("Token refund failed:", e));
      }
      if (body && typeof body === "object" && !Array.isArray(body)) {
        body = { ...body, tokens: failed ? remaining + cost : remaining };
      }
      return json(body);
    };
    return next();
  } catch (e) {
    console.error("spendTokens error:", e);
    return res.status(500).json({ success: false, error: "Internal server error" });
  }
};

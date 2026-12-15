import { ApiError } from "../errors.js";
import { tokensEnabled } from "../db.js";
import * as usage from "../usage.js";

/** POST /api/register-device  { device_id } -> balance. First time grants WELCOME_TOKENS. */
export const registerDevice = async (req, res) => {
  if (!tokensEnabled()) throw new ApiError(503, "Token balances are not enabled on this server", "TOKENS_DISABLED");

  const deviceId = usage.normalizeDeviceId(req.body?.device_id);
  if (!deviceId) throw new ApiError(400, "device_id is required and must be 1-128 chars [A-Za-z0-9._:-]", "DEVICE_ID_INVALID");

  const { tokens } = await usage.registerDevice(deviceId, usage.deviceMetadata(req.body), req.ip);
  res.json({ success: true, tokens });
};

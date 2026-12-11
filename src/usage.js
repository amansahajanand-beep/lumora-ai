import Usage from "./models/Usage.js";
import { config } from "./config.js";

const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function normalizeDeviceId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return DEVICE_ID_PATTERN.test(id) ? id : null;
}

export function deviceMetadata(body = {}) {
  const platform = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";
  const appVersion = typeof body.app_version === "string" ? body.app_version.trim() : "";
  return {
    platform: ["android", "ios"].includes(platform) ? platform : undefined,
    app_version: appVersion || undefined,
  };
}

/**
 * Registers a device_id. A device_id seen for the first time gets the welcome tokens;
 * later calls only return the balance (never grants again). Atomic across concurrent requests.
 */
export async function registerDevice(deviceId, metadata = {}) {
  const grant = config.welcomeTokens;
  const now = new Date();
  const update = [
    {
      $set: {
        device_id: deviceId,
        tokens: { $ifNull: ["$tokens", grant] },
        welcome_tokens_granted: { $ifNull: ["$welcome_tokens_granted", grant] },
        welcome_granted_at: { $ifNull: ["$welcome_granted_at", now] },
        last_used_at: now,
        platform: metadata.platform ? metadata.platform : "$platform",
        app_version: metadata.app_version ? metadata.app_version : "$app_version",
      },
    },
  ];

  for (let attempt = 0; ; attempt++) {
    try {
      const doc = await Usage.findOneAndUpdate({ device_id: deviceId }, update, {
        upsert: true,
        returnDocument: "after",
        updatePipeline: true,
        lean: true,
      });
      return { tokens: doc.tokens };
    } catch (e) {
      // Two first-time requests raced on the unique index: the document exists now, retry once.
      if (e.code === 11000 && attempt === 0) continue;
      throw e;
    }
  }
}

/** Atomically takes `cost` tokens. Returns the new balance, or null if there are not enough. */
export async function spendTokens(deviceId, cost) {
  const doc = await Usage.findOneAndUpdate(
    { device_id: deviceId, tokens: { $gte: cost } },
    { $inc: { tokens: -cost }, $set: { last_used_at: new Date() } },
    { returnDocument: "after", lean: true }
  );
  return doc ? doc.tokens : null;
}

export const refundTokens = (deviceId, cost) =>
  Usage.updateOne({ device_id: deviceId }, { $inc: { tokens: cost } });

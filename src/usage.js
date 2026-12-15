import crypto from "node:crypto";
import { ipKeyGenerator } from "express-rate-limit";
import Usage from "./models/Usage.js";
import WelcomeIp from "./models/WelcomeIp.js";
import CoinTransaction from "./models/CoinTransaction.js";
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

/** Network key of a client IP: IPv4 as is, IPv6 by its /56 prefix (one phone can rotate inside it). */
export function networkKey(ip) {
  if (typeof ip !== "string" || !ip) return "";
  return ipKeyGenerator(ip, 56);
}
const ipHash = (key) => crypto.createHash("sha256").update(`lumora-welcome:${config.admin.secret}:${key}`).digest("hex");

/**
 * Reserves one welcome grant for this IP. true = allowed (or no limit / no IP), false = this IP
 * already reached WELCOME_PER_IP new devices in the window. Atomic: the unique ip_hash index makes
 * concurrent requests count correctly. Never throws: on a database problem it allows (fail-open).
 */
async function reserveWelcome(ip) {
  const limit = config.welcomePerIp;
  const key = networkKey(ip);
  if (!limit || !key) return { allowed: true, hash: null };
  const hash = ipHash(key);
  const expireAt = new Date(Date.now() + config.welcomeIpWindowHours * 3600 * 1000);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await WelcomeIp.updateOne(
        { ip_hash: hash, count: { $lt: limit } },
        { $inc: { count: 1 }, $setOnInsert: { expire_at: expireAt } },
        { upsert: true }
      );
      return { allowed: true, hash };
    } catch (e) {
      if (e.code !== 11000) {
        console.error("Welcome IP limit check failed (allowing):", e.message);
        return { allowed: true, hash: null };
      }
      // Duplicate key: either the IP is at its limit, or two first requests raced. Check which.
      const doc = await WelcomeIp.findOne({ ip_hash: hash }, { count: 1 }).lean().catch(() => null);
      if (doc && doc.count >= limit) return { allowed: false, hash };
    }
  }
  return { allowed: false, hash };
}

const releaseWelcome = (hash) =>
  hash ? WelcomeIp.updateOne({ ip_hash: hash, count: { $gt: 0 } }, { $inc: { count: -1 } }).catch(() => {}) : null;

/**
 * Registers a device_id. A device_id seen for the first time gets the welcome tokens (unless its IP
 * already used up WELCOME_PER_IP: then it starts with 0); later calls only return the balance
 * (never grants again). Atomic across concurrent requests.
 */
export async function registerDevice(deviceId, metadata = {}, ip = "") {
  const existing = await Usage.exists({ device_id: deviceId });
  let reservation = { allowed: true, hash: null };
  if (!existing && config.welcomeTokens > 0) reservation = await reserveWelcome(ip);
  const grant = reservation.allowed ? config.welcomeTokens : 0;
  const result = await upsertDevice(deviceId, metadata, grant);
  if (result.created) {
    if (!reservation.allowed) {
      console.warn(`Welcome tokens withheld: IP limit reached (net ${reservation.hash.slice(0, 12)}, device ${deviceId})`);
    }
  } else if (reservation.allowed && reservation.hash) {
    releaseWelcome(reservation.hash); // a concurrent request created this device first: give the slot back
  }
  return { tokens: result.tokens };
}

/** Exported for the register rate limit: only requests that would create a device are counted. */
export const deviceExists = async (deviceId) => Boolean(deviceId && (await Usage.exists({ device_id: deviceId })));

async function upsertDevice(deviceId, metadata, grant) {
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
      const res = await Usage.findOneAndUpdate({ device_id: deviceId }, update, {
        upsert: true,
        returnDocument: "after",
        updatePipeline: true,
        lean: true,
        includeResultMetadata: true,
      });
      return { tokens: res.value.tokens, created: Boolean(res.lastErrorObject?.upserted) };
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

/**
 * Production runs with autoIndex off, so create the indexes this module relies on at startup:
 * WelcomeIp (unique ip_hash + TTL), Usage (unique device_id, createdAt) and CoinTransaction. Never stops the server.
 */
export async function ensureTokenIndexes() {
  for (const model of [WelcomeIp, Usage, CoinTransaction]) {
    try {
      await model.createIndexes();
    } catch (e) {
      console.error(`Could not create ${model.modelName} indexes:`, e.message);
    }
  }
}

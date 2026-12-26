import crypto from "node:crypto";

/**
 * AdMob rewarded-ad server-side verification (SSV).
 * AdMob calls our callback URL with the query  ...&signature=<base64url ECDSA>&key_id=<id>.
 * The signed text is the raw query string up to (not including) "&signature=".
 * Public keys: https://www.gstatic.com/admob/reward/verifier-keys.json
 */
const KEYS_URL = "https://www.gstatic.com/admob/reward/verifier-keys.json";
const TTL_MS = 24 * 3600 * 1000;

let keys = new Map(); // key_id -> pem
let loadedAt = 0;

async function loadKeys() {
  const res = await fetch(KEYS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`verifier keys HTTP ${res.status}`);
  const json = await res.json();
  keys = new Map((json.keys || []).map((k) => [String(k.keyId), k.pem]));
  loadedAt = Date.now();
}

async function pemFor(keyId) {
  if (!keys.has(keyId) || Date.now() - loadedAt > TTL_MS) {
    try { await loadKeys(); } catch (e) { if (!keys.has(keyId)) throw e; } // keep using the cached key if the refresh fails
  }
  return keys.get(keyId);
}

/** true only when the query was signed by AdMob. Never throws for a bad signature. */
export async function verifySsv(rawQuery) {
  const cut = rawQuery.indexOf("&signature=");
  if (cut < 0) return false;
  const params = new URLSearchParams(rawQuery.slice(cut + 1));
  const signature = params.get("signature");
  const keyId = params.get("key_id");
  if (!signature || !keyId) return false;
  const pem = await pemFor(keyId);
  if (!pem) return false;
  try {
    return crypto.verify("sha256", Buffer.from(rawQuery.slice(0, cut)), pem, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** Tests only: install keys without calling Google. */
export const setKeysForTests = (map) => { keys = new Map(map); loadedAt = Date.now(); };

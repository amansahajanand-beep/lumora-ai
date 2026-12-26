import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const int = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};
const noLimitIfZero = (n) => (n === 0 ? Infinity : n);
const flag = (name) => /^(1|true|yes|on)$/i.test(process.env[name] || "");

// Read lazily so tests can change process.env between requests.
export const config = {
  get port() { return int(process.env.PORT, 3003); },
  get corsOrigin() { return process.env.CORS_ORIGIN || "*"; },
  get cdnBase() { return (process.env.CDN_BASE_URL || "").replace(/\/+$/, ""); },
  get mongoUri() { return process.env.MONGODB_URI || ""; },
  // Rewarded ads (defaults; the admin dashboard overrides them in the database)
  get adRewardCoins() { return int(process.env.AD_REWARD_COINS, 10) || 10; },
  get adDailyLimit() { return int(process.env.AD_DAILY_LIMIT, 5) || 5; },
  // POST /api/v1/wallet/coins (the app adds coins). No WALLET_API_KEY = endpoint off.
  wallet: {
    get apiKey() { return (process.env.WALLET_API_KEY || "").trim(); },
    // 0 = no limit (Infinity). Not set = 100 per request / 500 per day.
    get maxPerRequest() { return noLimitIfZero(int(process.env.WALLET_MAX_PER_REQUEST, 100)); },
    get maxPerDay() { return noLimitIfZero(int(process.env.WALLET_MAX_PER_DAY, 500)); },
  },
  get welcomeTokens() { return int(process.env.WELCOME_TOKENS, 50); },
  // Anti-abuse: at most this many NEW devices per IP get welcome tokens per window (0 = no limit).
  get welcomePerIp() { return int(process.env.WELCOME_PER_IP, 5); },
  get welcomeIpWindowHours() { return int(process.env.WELCOME_IP_WINDOW_HOURS, 24) || 24; },
  // POST /api/register-device: requests per minute per IP that create a NEW device (0 = no limit).
  get registerRateLimit() { return int(process.env.REGISTER_RATE_LIMIT_PER_MIN, 30); },
  get seedFile() {
    return path.resolve(ROOT, process.env.SEED_FILE || "data/lumora_ai_tools.json");
  },
  get uploadsDir() { return path.resolve(ROOT, process.env.UPLOADS_DIR || "uploads"); },
  get resultsDir() { return path.resolve(ROOT, process.env.RESULTS_DIR || "public/results"); },
  get publicDir() { return path.resolve(ROOT, "public"); },
  // Generated videos kept for good (local fallback when DigitalOcean Spaces is not configured).
  get videosDir() { return path.resolve(ROOT, process.env.VIDEOS_DIR || "public/videos"); },
  ailab: {
    get apiKey() { return process.env.AILAB_API_KEY || ""; },
    get baseUrl() { return process.env.AILAB_BASE_URL || "https://www.ailabapi.com"; },
    get pollMs() { return int(process.env.AILAB_POLL_MS, 5000) || 5000; },
    get maxWaitMs() { return int(process.env.AILAB_MAX_WAIT_MS, 5 * 60 * 1000); },
  },
  video: {
    // Accepts "http://host" or "http://host/v1": the client paths already start with /v1.
    get baseUrl() { return (process.env.VIDEO_API_BASE_URL || "").trim().replace(/\/+$/, "").replace(/\/v1$/i, ""); },
    get apiKey() { return (process.env.VIDEO_API_KEY || "").trim(); },
    // scheme://host[:port] of the video API: its preview videos are allowed in the admin page (CSP media-src).
    get origin() { try { return new URL(this.baseUrl).origin; } catch { return ""; } },
    get pollMs() { return int(process.env.VIDEO_POLL_MS, 3000) || 3000; },
    // Delay before the first retry of a failed start (then x3). Only network / 502 / 503 / 504 are retried.
    get retryMs() { return int(process.env.VIDEO_RETRY_MS, 1000) || 1000; },
    // A generation that Mytrend does not finish in this time is failed and refunded.
    get maxWaitMs() { return int(process.env.VIDEO_MAX_WAIT_MS, 10 * 60 * 1000); },
    // Never imported even if the API lists them (test / junk entries). Comma-separated, case-insensitive; set to empty to allow everything.
    get excludeCategories() { return String(process.env.VIDEO_EXCLUDE_CATEGORIES ?? "uncategorized").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean); },
    get excludeTemplates() { return String(process.env.VIDEO_EXCLUDE_TEMPLATES ?? "ugtuhgyu").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean); },
    // Mytrend serves previews over plain http, which browsers and apps refuse on https pages.
    // When on (default), the import/sync copies each preview video to our own storage (https). Set VIDEO_COPY_PREVIEWS=0 to keep the Mytrend links.
    get copyPreviews() { return !/^(0|false|no|off)$/i.test(String(process.env.VIDEO_COPY_PREVIEWS ?? "1").trim()); },
  },
  admin: {
    get password() { return process.env.ADMIN_PASSWORD || ""; },
    get secret() { return process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || ""; },
  },
  spaces: {
    get key() { return process.env.SPACES_KEY || ""; },
    get secret() { return process.env.SPACES_SECRET || ""; },
    get bucket() { return process.env.SPACES_BUCKET || ""; },
    get region() { return process.env.SPACES_REGION || ""; }, // e.g. blr1, nyc3, sgp1
    get prefix() { return (process.env.SPACES_PREFIX ?? "templates").replace(/^\/+|\/+$/g, ""); },
    // Mytrend preview videos copied to our storage: kept apart from users' generated videos (videoPrefix) so a cleanup of those cannot remove them.
    get previewPrefix() { return (process.env.SPACES_PREVIEW_PREFIX ?? `${this.prefix ? this.prefix + "/" : ""}video`).replace(/^\/+|\/+$/g, ""); },
    get videoPrefix() { return (process.env.SPACES_VIDEO_PREFIX ?? "videos").replace(/^\/+|\/+$/g, ""); }, // generated videos
    get endpoint() { return process.env.SPACES_ENDPOINT || `https://${this.region}.digitaloceanspaces.com`; },
    // Public base URL (set to your CDN / custom domain if you use one)
    get publicUrl() { return (process.env.SPACES_PUBLIC_URL || `https://${this.bucket}.${this.region}.digitaloceanspaces.com`).replace(/\/+$/, ""); },
    get enabled() { return !!(this.key && this.secret && this.bucket && this.region); },
  },
  get mockAi() { return flag("MOCK_AI"); },
  get mockAiFree() { return flag("MOCK_AI_FREE"); },
  get mockAiImage() { return process.env.MOCK_AI_IMAGE || "/templates/mockup.png"; },
};

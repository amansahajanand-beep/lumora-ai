import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const int = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};
const flag = (name) => /^(1|true|yes|on)$/i.test(process.env[name] || "");

// Read lazily so tests can change process.env between requests.
export const config = {
  get port() { return int(process.env.PORT, 3003); },
  get corsOrigin() { return process.env.CORS_ORIGIN || "*"; },
  get cdnBase() { return (process.env.CDN_BASE_URL || "").replace(/\/+$/, ""); },
  get mongoUri() { return process.env.MONGODB_URI || ""; },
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
  ailab: {
    get apiKey() { return process.env.AILAB_API_KEY || ""; },
    get baseUrl() { return process.env.AILAB_BASE_URL || "https://www.ailabapi.com"; },
    get pollMs() { return int(process.env.AILAB_POLL_MS, 5000) || 5000; },
    get maxWaitMs() { return int(process.env.AILAB_MAX_WAIT_MS, 5 * 60 * 1000); },
  },
  video: {
    get baseUrl() { return (process.env.VIDEO_API_BASE_URL || "").replace(/\/+$/, ""); },
    get apiKey() { return process.env.VIDEO_API_KEY || ""; },
    get pollMs() { return int(process.env.VIDEO_POLL_MS, 3000) || 3000; },
    get maxWaitMs() { return int(process.env.VIDEO_MAX_WAIT_MS, 10 * 60 * 1000); },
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
    get endpoint() { return process.env.SPACES_ENDPOINT || `https://${this.region}.digitaloceanspaces.com`; },
    // Public base URL (set to your CDN / custom domain if you use one)
    get publicUrl() { return (process.env.SPACES_PUBLIC_URL || `https://${this.bucket}.${this.region}.digitaloceanspaces.com`).replace(/\/+$/, ""); },
    get enabled() { return !!(this.key && this.secret && this.bucket && this.region); },
  },
  get mockAi() { return flag("MOCK_AI"); },
  get mockAiFree() { return flag("MOCK_AI_FREE"); },
  get mockAiImage() { return process.env.MOCK_AI_IMAGE || "/templates/mockup.png"; },
};

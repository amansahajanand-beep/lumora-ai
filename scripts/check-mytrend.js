// Live Mytrend connection check. Reads VIDEO_API_BASE_URL / VIDEO_API_KEY from .env.
// Usage: node scripts/check-mytrend.js   (prints a sanitized summary, never the key)
import { testConnection, EXPECTED_MAIN_CATEGORIES } from "../src/video/client.js";

const r = await testConnection();
console.log(`Mytrend connection: ${r.ok ? "OK" : "FAILED"} - ${r.message}${r.http_status ? ` (HTTP ${r.http_status})` : ""}`);
if (r.ok) {
  console.log(`Main categories (${r.count}): ${r.categories.join(", ")}`);
  if (r.expected_missing.length) console.log(`Expected but not returned: ${r.expected_missing.join(", ")}`);
  if (r.unexpected.length) console.log(`Returned but not in the guide list: ${r.unexpected.join(", ")}`);
  if (r.private_scope_warning) console.log("WARNING: a private 18+ category is visible. Ask the owner to scope this key to main categories.");
  if (!r.expected_missing.length && !r.unexpected.length) console.log(`All ${EXPECTED_MAIN_CATEGORIES.length} expected main categories are present.`);
}
process.exit(r.ok ? 0 : 1);

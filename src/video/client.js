import axios from "axios";
import { config } from "../config.js";
import { ApiError } from "../errors.js";

// Client of the external video API:
//   POST /v1/categories/{category}/generate  (X-API-Key)  -> { task_id }
//   GET  /v1/generate/{task_id}              (X-API-Key)  -> { status, ...video url }
/** Upstream text is shown to admins: never let a key (ours or any key-shaped string) through. */
export function redact(text) {
  const key = config.video.apiKey;
  let out = String(text ?? "");
  if (key) out = out.split(key).join("[redacted]");
  return out.replace(/mtk_[A-Za-z0-9]+(_[A-Za-z0-9]+)?/g, "[redacted]");
}

function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") return new ApiError(504, "Video API request timed out");
  const data = error.response?.data;
  const message = redact(data?.error?.message || (typeof data?.error === "string" ? data.error : "") || data?.message || error.message || "Video API request failed");
  const code = data?.error?.code;
  const upstream = error.response?.status;
  if (upstream === 400 || upstream === 413 || upstream === 415 || upstream === 422) return new ApiError(422, message, code);
  if (upstream === 429) return new ApiError(429, message, code);
  if (upstream === 401 || upstream === 403) console.error("[video] the video API rejected our key (check VIDEO_API_KEY)");
  return new ApiError(502, upstream === 401 || upstream === 403 ? "Video service is unavailable" : message, code);
}

function findUrl(value, depth = 0) {
  if (typeof value === "string") return /^https?:\/\//i.test(value) ? value : undefined;
  if (!value || typeof value !== "object" || depth > 4) return undefined;
  for (const child of Object.values(value)) {
    const found = findUrl(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function extractVideoUrl(body) {
  const pick = (o) => o && (o.video_url || o.video || o.output_url || o.result_url || o.url);
  const url = [body, body?.result, body?.data, body?.output].map(pick).find((v) => typeof v === "string") || findUrl(body);
  if (!url) throw new ApiError(502, "Video API returned no video URL");
  return url;
}

const list = (body, ...keys) => {
  for (const k of keys) if (Array.isArray(body?.[k])) return body[k];
  return Array.isArray(body) ? body : [];
};

export async function getJson(path) {
  const { baseUrl, apiKey } = config.video;
  if (!baseUrl || !apiKey) throw new ApiError(500, "VIDEO_API_BASE_URL / VIDEO_API_KEY are not configured");
  try {
    return (await axios.get(`${baseUrl}${path}`, { headers: { "X-API-Key": apiKey }, timeout: 30 * 1000 })).data;
  } catch (error) {
    throw toApiError(error);
  }
}

// Categories that must never be imported even if a key can see them (18+ / private content).
const PRIVATE_ID = /(^|[_-])(adult|nsfw|xxx|erotic|private|18|18plus)([_-]|$)|^romance_kissing([_-]|$)/i;
const isFalse = (v) => v === false || v === 0 || /^(false|0|no)$/i.test(String(v ?? ""));

/** Categories / templates the admin keeps out on purpose (VIDEO_EXCLUDE_CATEGORIES / VIDEO_EXCLUDE_TEMPLATES, default "uncategorized" / "ugtuhgyu"). */
export const isExcludedCategory = (id) => config.video.excludeCategories.includes(String(id ?? "").trim().toLowerCase());
export const isExcludedTemplate = (id) => config.video.excludeTemplates.includes(String(id ?? "").trim().toLowerCase());

/** True when a remote category entry looks private / adult / 18+ (id pattern or an explicit flag). */
export function isPrivateCategory(entry) {
  if (!entry || typeof entry !== "object") return false;
  const id = String(entry.id ?? entry.slug ?? entry.category ?? "");
  if (PRIVATE_ID.test(id)) return true;
  return hasPrivateMarkers(entry);
}

/** Explicit markers on a remote entry: a non-main section, a private/adult flag, or a minimum age of 18+. */
function hasPrivateMarkers(entry) {
  const section = String(entry.section ?? "").toLowerCase();
  if (section && section !== "main" && section !== "public") return true;
  for (const flag of ["private", "adult", "is_adult", "nsfw", "age_restricted", "restricted"]) {
    if (flag in entry && !isFalse(entry[flag])) return true;
  }
  const minAge = Number(entry.min_age ?? entry.age_min ?? 0);
  return Number.isFinite(minAge) && minAge >= 18;
}

// Template ids / titles that name adult content (a bare "18" is NOT used: a "birthday_18" template is fine).
const PRIVATE_TEMPLATE_TEXT = /(^|[\s_-])(adult|nsfw|xxx|erotic|private|18\+|18plus|romance[\s_-]?kissing)([\s_-]|$)/i;

/** True when a remote template looks private / adult / 18+ (explicit markers, or its id/title says so). */
export function isPrivateTemplate(entry) {
  if (!entry || typeof entry !== "object") return false;
  return hasPrivateMarkers(entry) || PRIVATE_TEMPLATE_TEXT.test(String(entry.id ?? "")) || PRIVATE_TEMPLATE_TEXT.test(String(entry.title ?? entry.name ?? ""));
}

const TEMPLATE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Reads the answer of GET /v1/categories/{category}/templates.
 * Returns { templates: [{ id, title, faces, slot_labels, preview_url, duration_s, width, height }], excluded: [id], mismatched: [id] }.
 * Private-looking templates go to `excluded`; templates that name another category go to `mismatched`.
 * Throws ApiError(502) when the answer has no template list.
 */
export function normalizeTemplates(body, category) {
  const raw = Array.isArray(body) ? body : Array.isArray(body?.templates) ? body.templates : Array.isArray(body?.data) ? body.data : null;
  if (!raw) throw new ApiError(502, "Video API returned an unexpected templates response");
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const templates = [];
  const excluded = [];
  const mismatched = [];
  const seen = new Set();
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const id = String(t.id ?? t.template_id ?? t.slug ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (isPrivateTemplate(t) || isExcludedTemplate(id)) { excluded.push(id); continue; }
    if (t.category && String(t.category) !== category) { mismatched.push(id); continue; }
    const faces = Number(t.faces) === 2 || String(t.type).toLowerCase() === "duo" ? 2 : 1;
    const preview = String(t.preview_url ?? t.preview ?? "").trim();
    templates.push({
      id,
      title: String(t.title ?? t.name ?? "").trim(),
      faces,
      slot_labels: Array.isArray(t.slot_labels) ? t.slot_labels.map((l) => String(l).trim()).filter(Boolean) : [],
      preview_url: /^https?:\/\/\S+$/i.test(preview) ? preview : "",
      duration_s: num(t.duration_s),
      width: num(t.width),
      height: num(t.height),
      valid_id: TEMPLATE_ID.test(id),
    });
  }
  return { templates, excluded, mismatched };
}

/** Templates of one MAIN category. The category must come from fetchMainCategories(). */
export async function fetchCategoryTemplates(category) {
  // Defence in depth: a private / 18+ or excluded category is never even requested, whoever calls this.
  if (isPrivateCategory({ id: category }) || isExcludedCategory(category)) return { templates: [], excluded: [], mismatched: [] };
  return normalizeTemplates(await getJson(`/v1/categories/${encodeURIComponent(category)}/templates`), category);
}

/**
 * Reads the categories of a GET /v1/categories?section=main answer.
 * Returns { categories: [{ id, name, count }], excluded: [id] }; private-looking entries go to `excluded`.
 * Throws ApiError(502) when the answer has no category list at all.
 */
export function normalizeMainCategories(body) {
  const raw = Array.isArray(body) ? body : Array.isArray(body?.categories) ? body.categories : Array.isArray(body?.data) ? body.data : null;
  if (!raw) throw new ApiError(502, "Video API returned an unexpected categories response");
  const categories = [];
  const excluded = [];
  const seen = new Set();
  for (const c of raw) {
    const id = String((c && typeof c === "object" ? c.id ?? c.slug ?? c.category : c) ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (isPrivateCategory(c) || isExcludedCategory(id)) { excluded.push(id); continue; }
    const count = Number(c?.count);
    categories.push({ id, name: typeof c?.name === "string" ? c.name.trim() : "", count: Number.isFinite(count) ? count : null });
  }
  return { categories, excluded };
}

/** Main/public categories only (section=main). Never falls back to the unfiltered list. */
export async function fetchMainCategories() {
  return normalizeMainCategories(await getJson("/v1/categories?section=main"));
}

/** Remote catalog: [{ id, templates: [{ id, name, preview }] }] */
export async function fetchRemoteCatalog() {
  const { categories: cats } = await fetchMainCategories();
  const out = [];
  for (const c of cats) {
    const id = String(c.id ?? c.slug ?? c.category ?? "");
    if (!id) continue;
    const tpls = list(await getJson(`/v1/categories/${encodeURIComponent(id)}/templates`), "templates", "data", "items").filter((t) => !isPrivateTemplate(t)).map((t) => ({
      id: String(t.id ?? t.template_id ?? t.slug ?? ""),
      name: String(t.name ?? t.title ?? ""),
      preview: t.preview_url ?? t.preview ?? t.thumbnail_url ?? t.thumbnail ?? t.image ?? "",
    })).filter((t) => t.id);
    out.push({ id, name: String(c.name ?? ""), templates: tpls });
  }
  return out;
}

/**
 * The old synchronous generator (wrong endpoint, no consent, one photo) is retired.
 * Video generation now runs as a background task: see src/video/tasks.js and POST /api/video/templates/{id}/generate.
 * This stub only answers callers that still reach it through the shared feature registry (the partner API).
 */
export async function runVideo() {
  throw new ApiError(501, "Video templates are generated through POST /api/video/templates/{id}/generate (with photo consent)", "VIDEO_NOT_SUPPORTED_HERE");
}

// Main categories the Mytrend guide lists (informational only: the live list can change).
export const EXPECTED_MAIN_CATEGORIES = ["action", "adventure", "birthday", "dance", "festival", "general", "helloween", "sports", "trending"];
// Categories that must never be visible to a main-only key.
const PRIVATE_CATEGORIES = ["romance_kissing"];

/**
 * Connection test: GET {base}/v1/categories?section=main with the X-API-Key header.
 * Never throws and never returns or logs the key, the upstream headers or the raw error.
 */
export async function testConnection() {
  const { baseUrl, apiKey } = config.video;
  const result = { ok: false, http_status: null, message: "", count: 0, categories: [], expected_missing: [], unexpected: [], private_scope_warning: false };
  if (!baseUrl) return { ...result, message: "VIDEO_API_BASE_URL is not set" };
  if (!apiKey) return { ...result, message: "VIDEO_API_KEY is not set" };
  try {
    const res = await axios.get(`${baseUrl}/v1/categories`, { params: { section: "main" }, headers: { "X-API-Key": apiKey }, timeout: 15 * 1000 });
    const list = categoryList(res.data);
    const ids = list.map((c) => String(c?.id ?? c?.slug ?? "")).filter(Boolean);
    if (res.status !== 200 || !ids.length) {
      return { ...result, http_status: res.status, message: "Connected, but the API returned no categories" };
    }
    return {
      ...result,
      ok: true,
      http_status: res.status,
      message: "Connected",
      count: ids.length,
      categories: ids,
      expected_missing: EXPECTED_MAIN_CATEGORIES.filter((id) => !ids.includes(id)),
      unexpected: ids.filter((id) => !EXPECTED_MAIN_CATEGORIES.includes(id)),
      private_scope_warning: ids.some((id) => PRIVATE_CATEGORIES.includes(id) || isPrivateCategory({ id })),
    };
  } catch (error) {
    const status = error.response?.status ?? null;
    let message = "Could not reach the video API";
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") message = "Video API request timed out";
    else if (status === 401 || status === 403) message = `The video API rejected the key (HTTP ${status})`;
    else if (status === 429) message = "The video API rate limit was hit (HTTP 429)";
    else if (status) message = `The video API answered HTTP ${status}`;
    return { ...result, http_status: status, message };
  }
}

function categoryList(body) {
  if (Array.isArray(body?.categories)) return body.categories;
  return Array.isArray(body) ? body : [];
}

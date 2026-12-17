import axios from "axios";
import FormData from "form-data";
import fs from "node:fs";
import crypto from "node:crypto";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { redact } from "./client.js";

// Mytrend video generation API, exactly as documented:
//   POST /v1/generate           multipart: image, template_id | category, age_confirmed, rights_confirmed
//                               (+ image_2, age_confirmed_2, rights_confirmed_2 for two-person templates)
//   GET  /v1/generate/{task_id} -> queued | processing | completed (video_url) | failed (error_category, can_retry)
// Headers: X-API-Key and X-Mytrend-End-User. Mytrend credentials only: no AILab key, URL or fallback.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryDelays = () => [config.video.retryMs, config.video.retryMs * 3];

/** Stable id for one app device that is sent to Mytrend instead of the raw device id (privacy). */
export function endUserId(deviceId) {
  const digest = crypto.createHash("sha256").update(`mytrend-user:${config.admin.secret}:${deviceId}`).digest("hex");
  return `lumora-${digest.slice(0, 32)}`;
}

function need() {
  const { baseUrl, apiKey } = config.video;
  if (!baseUrl || !apiKey) throw new ApiError(500, "VIDEO_API_BASE_URL / VIDEO_API_KEY are not configured", "VIDEO_NOT_CONFIGURED");
  return { baseUrl, headers: { "X-API-Key": apiKey } };
}

const upstreamCode = (e) => e.response?.data?.error?.code || e.response?.data?.code || undefined;
const upstreamMessage = (e) => redact(e.response?.data?.error?.message || (typeof e.response?.data?.error === "string" ? e.response.data.error : "") || e.response?.data?.message || "").slice(0, 300);
const isTransient = (e) => !e.response || e.code === "ECONNABORTED" || e.code === "ETIMEDOUT" || [502, 503, 504].includes(e.response.status);

/** Maps a failed Mytrend call to the error the app sees. Never contains the key. */
function mapError(e) {
  if (e instanceof ApiError) return e;
  const status = e.response?.status;
  const code = upstreamCode(e);
  const msg = upstreamMessage(e);
  if (!status) return Object.assign(new ApiError(504, e.code === "ECONNABORTED" || e.code === "ETIMEDOUT" ? "The video service timed out" : "The video service is unreachable", "SERVICE_UNAVAILABLE"), { transient: true });
  if (status === 401 || status === 403) {
    console.error("[video] Mytrend rejected our key (check VIDEO_API_KEY)");
    return new ApiError(502, "Video service is unavailable", "SERVICE_UNAVAILABLE");
  }
  if (status === 429) return Object.assign(new ApiError(429, msg || "The video service is busy, try again shortly", code || "RATE_LIMITED"), { retryAfter: Number(e.response.headers?.["retry-after"]) || undefined, transient: true });
  if (status === 404 && /template/i.test(`${code} ${msg}`)) return new ApiError(404, "This video template is no longer available", "TEMPLATE_UNAVAILABLE");
  if ([400, 404, 413, 415, 422].includes(status)) return new ApiError(422, msg || "The video service rejected the request", code || "REJECTED");
  return Object.assign(new ApiError(502, "Video service is unavailable", "SERVICE_UNAVAILABLE"), { transient: isTransient(e) });
}

/**
 * Starts a generation. Transient failures (network, 502/503/504) are retried; a repeated POST is safe because
 * Mytrend answers an identical running request with the same task (created:false).
 * @param photos [{ path, filename, mimetype }]  1 or 2
 * @param consent { age_confirmed, rights_confirmed, age_confirmed_2?, rights_confirmed_2? } booleans
 * @returns { taskId, created, attempts }
 */
export async function startGeneration({ endUser, templateId, category, photos, consent }) {
  const { baseUrl, headers } = need();
  const delays = retryDelays();
  let lastError;
  for (let attempt = 1; attempt <= delays.length + 1; attempt++) {
    const form = new FormData(); // streams are single-use: rebuild for every attempt
    if (templateId) form.append("template_id", templateId); else form.append("category", category);
    form.append("age_confirmed", String(consent.age_confirmed === true));
    form.append("rights_confirmed", String(consent.rights_confirmed === true));
    photos.forEach((p, i) => form.append(i === 0 ? "image" : "image_2", fs.createReadStream(p.path), { filename: p.filename || `photo${i + 1}`, contentType: p.mimetype }));
    if (photos.length > 1) {
      form.append("age_confirmed_2", String(consent.age_confirmed_2 === true));
      form.append("rights_confirmed_2", String(consent.rights_confirmed_2 === true));
    }
    try {
      const res = await axios.post(`${baseUrl}/v1/generate`, form, {
        headers: { ...form.getHeaders(), ...headers, "X-Mytrend-End-User": endUser },
        timeout: 120 * 1000, maxBodyLength: Infinity, maxContentLength: 5 * 1024 * 1024,
      });
      const taskId = res.data?.task_id ?? res.data?.id;
      if (!taskId) throw new ApiError(502, "Video service did not return a task id", "SERVICE_UNAVAILABLE");
      return { taskId: String(taskId), created: res.data?.created !== false, attempts: attempt };
    } catch (e) {
      lastError = mapError(e);
      lastError.attempts = attempt;
      if (!lastError.transient || lastError.status === 429 || attempt > delays.length) break;
      await sleep(delays[attempt - 1]);
    }
  }
  throw lastError;
}

/**
 * One status poll. Returns { status: queued|processing|completed|failed, progress, message, video_url?, error_category?, can_retry? }.
 * Throws an error with `.transient = true` for failures worth polling through (network, 5xx, 429).
 */
export async function fetchStatus(upstreamId, endUser) {
  const { baseUrl, headers } = need();
  let data;
  try {
    data = (await axios.get(`${baseUrl}/v1/generate/${encodeURIComponent(upstreamId)}`, { headers: { ...headers, "X-Mytrend-End-User": endUser }, timeout: 30 * 1000 })).data;
  } catch (e) {
    const err = mapError(e);
    if (e.response?.status === 404) throw Object.assign(new ApiError(502, "The video service lost this task", "SERVICE_UNAVAILABLE"), { transient: false });
    throw err;
  }
  const raw = String(data?.status || "").toLowerCase();
  const status = ["completed", "complete", "succeeded", "success", "done"].includes(raw) ? "completed"
    : ["failed", "failure", "error", "cancelled", "canceled"].includes(raw) ? "failed"
    : raw === "queued" || raw === "pending" ? "queued" : "processing";
  const progress = Number.isFinite(Number(data?.progress)) ? Math.max(0, Math.min(100, Math.round(Number(data.progress)))) : undefined;
  return {
    status, progress,
    message: redact(data?.message || "").slice(0, 300),
    video_url: typeof data?.video_url === "string" ? data.video_url : undefined,
    error_category: data?.error_category === "photo" ? "photo" : data?.error_category ? "service" : undefined,
    can_retry: data?.can_retry !== false,
  };
}

const MAX_VIDEO_BYTES = 300 * 1024 * 1024;

/** Downloads the finished video (short-lived link, no key needed) to destPath. Returns the byte size. */
export async function downloadVideo(url, destPath, { maxBytes = MAX_VIDEO_BYTES, timeout = 5 * 60 * 1000, maxRedirects = 3, minBytes = 1024 } = {}) {
  if (!/^https?:\/\//i.test(url || "")) throw new ApiError(502, "The video service returned an invalid video link", "SERVICE_UNAVAILABLE");
  let res;
  try {
    res = await axios.get(url, { responseType: "stream", timeout, maxRedirects, maxContentLength: maxBytes });
  } catch (e) {
    throw Object.assign(new ApiError(502, "Could not download the finished video", "DOWNLOAD_FAILED"), { transient: true, cause: undefined });
  }
  const out = fs.createWriteStream(destPath);
  let bytes = 0;
  try {
    await new Promise((resolve, reject) => {
      res.data.on("data", (chunk) => { bytes += chunk.length; if (bytes > maxBytes) res.data.destroy(new Error("too large")); });
      res.data.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
      res.data.pipe(out);
    });
  } catch {
    fs.rm(destPath, { force: true }, () => {});
    throw Object.assign(new ApiError(502, "Could not download the finished video", "DOWNLOAD_FAILED"), { transient: true });
  }
  const head = Buffer.alloc(12);
  const fd = fs.openSync(destPath, "r");
  try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
  if (bytes < minBytes || head.toString("ascii", 4, 8) !== "ftyp") { // an MP4/MOV file starts with an "ftyp" box
    fs.rm(destPath, { force: true }, () => {});
    throw Object.assign(new ApiError(502, "The downloaded file is not a valid video", "DOWNLOAD_INVALID"), { transient: true });
  }
  return bytes;
}

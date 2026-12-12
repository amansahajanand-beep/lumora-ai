import axios from "axios";
import FormData from "form-data";
import fs from "node:fs";
import { config } from "../config.js";
import { ApiError } from "../errors.js";

// Client of the external video API:
//   POST /v1/categories/{category}/generate  (X-API-Key)  -> { task_id }
//   GET  /v1/generate/{task_id}              (X-API-Key)  -> { status, ...video url }
const OK = new Set(["succeeded", "success", "completed", "complete", "done", "finished"]);
const BAD = new Set(["failed", "failure", "error", "cancelled", "canceled"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") return new ApiError(504, "Video API request timed out");
  const data = error.response?.data;
  const message = data?.error?.message || (typeof data?.error === "string" ? data.error : "") || data?.message || error.message || "Video API request failed";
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

/** Remote catalog: [{ id, templates: [{ id, name, preview }] }] */
export async function fetchRemoteCatalog() {
  const cats = list(await getJson("/v1/categories"), "categories", "data");
  const out = [];
  for (const c of cats) {
    const id = String(c.id ?? c.slug ?? c.category ?? "");
    if (!id) continue;
    const tpls = list(await getJson(`/v1/categories/${encodeURIComponent(id)}/templates`), "templates", "data", "items").map((t) => ({
      id: String(t.id ?? t.template_id ?? t.slug ?? ""),
      name: String(t.name ?? t.title ?? ""),
      preview: t.preview_url ?? t.preview ?? t.thumbnail_url ?? t.thumbnail ?? t.image ?? "",
    })).filter((t) => t.id);
    out.push({ id, name: String(c.name ?? ""), templates: tpls });
  }
  return out;
}

/**
 * Starts a video on the remote API and waits for it.
 * @param files  [{ path, filename, mimetype }]  the photo(s)
 * @param fields { category, template? }
 */
export async function runVideo({ files, fields }) {
  const { baseUrl, apiKey, pollMs, maxWaitMs } = config.video;
  if (!baseUrl || !apiKey) throw new ApiError(500, "VIDEO_API_BASE_URL / VIDEO_API_KEY are not configured");
  const headers = { "X-API-Key": apiKey };

  const form = new FormData();
  for (const f of files) form.append("image", fs.createReadStream(f.path), { filename: f.filename || "image", contentType: f.mimetype });
  if (fields.template) form.append("template", fields.template);

  let taskId;
  try {
    const res = await axios.post(`${baseUrl}/v1/categories/${encodeURIComponent(fields.category)}/generate`, form, {
      headers: { ...form.getHeaders(), ...headers },
      params: fields.template ? { template: fields.template } : undefined,
      timeout: 120 * 1000,
      maxBodyLength: Infinity,
    });
    taskId = res.data?.task_id ?? res.data?.id;
    if (!taskId) throw new ApiError(502, "Video API did not return a task_id");
  } catch (error) {
    throw toApiError(error);
  }
  console.log(`[video] ${fields.category}${fields.template ? "/" + fields.template : ""} task ${taskId}`);

  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    await sleep(pollMs);
    let data;
    try {
      data = (await axios.get(`${baseUrl}/v1/generate/${encodeURIComponent(taskId)}`, { headers, timeout: 30 * 1000 })).data;
    } catch (error) {
      throw toApiError(error);
    }
    const status = String(data?.status || "").toLowerCase();
    if (OK.has(status)) return { video: extractVideoUrl(data), taskId };
    if (BAD.has(status)) {
      const msg = data?.error?.message || (typeof data?.error === "string" ? data.error : "") || "Video generation failed";
      throw new ApiError(422, msg, data?.error?.code || "TASK_FAILED");
    }
  }
  throw new ApiError(504, "Video generation timed out");
}

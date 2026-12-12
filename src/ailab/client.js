import axios from "axios";
import FormData from "form-data";
import fs from "node:fs";
import { config } from "../config.js";
import { ApiError } from "../errors.js";

const REQUEST_TIMEOUT_MS = 90 * 1000;

// ---- image validation (by real content, not the client supplied mimetype) ----

export function detectImageType(filePath) {
  const head = Buffer.alloc(12);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, head, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (head.subarray(0, 4).toString() === "RIFF" && head.subarray(8, 12).toString() === "WEBP") return "webp";
  return null;
}

// ---- upstream errors ----

function toApiError(error) {
  if (error instanceof ApiError) return error;

  if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
    return new ApiError(504, "AILab request timed out");
  }

  const data = error.response?.data;
  const message = data?.error_msg || data?.error_detail?.message || error.message || "AILab request failed";
  const code = data?.error_detail?.code || data?.error_code_str;
  const upstream = error.response?.status;

  // Bad input (no body detected, image too big, ...) is the caller's problem; a bad key,
  // exhausted quota or an outage is not, and is reported as a bad gateway.
  if (upstream === 400 || upstream === 422) return new ApiError(422, message, code);
  if (upstream === 429) return new ApiError(429, message, code);
  return new ApiError(502, message, code);
}

// A 200 response can still carry a business error.
function assertProviderOk(data) {
  if (data?.error_code && data.error_code !== 0) {
    throw new ApiError(422, data.error_msg || data.error_detail?.message || "AILab rejected the request", data.error_detail?.code);
  }
}

/**
 * POSTs multipart form data to an AILab endpoint.
 * @param files  [{ field, path, filename, mimetype }]  (field = the upstream field name)
 * @param fields plain form fields; undefined values are skipped
 */
export async function postForm(pathname, files, fields = {}) {
  if (!config.ailab.apiKey) throw new ApiError(500, "AILAB_API_KEY is not configured");

  const form = new FormData();
  for (const f of files) {
    form.append(f.field, fs.createReadStream(f.path), { filename: f.filename || "image", contentType: f.mimetype });
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) form.append(key, String(value));
  }

  try {
    const response = await axios.post(`${config.ailab.baseUrl}${pathname}`, form, {
      headers: { ...form.getHeaders(), "ailabapi-api-key": config.ailab.apiKey },
      timeout: REQUEST_TIMEOUT_MS,
      maxBodyLength: Infinity,
    });
    assertProviderOk(response.data);
    return response.data;
  } catch (error) {
    throw toApiError(error);
  }
}

/** Polls the async task endpoint until the task is done. Resolves with the task's `data`. */
export async function pollTask(taskId) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < config.ailab.maxWaitMs) {
    await new Promise((resolve) => setTimeout(resolve, config.ailab.pollMs));

    let data;
    try {
      const response = await axios.get(`${config.ailab.baseUrl}/api/common/query-async-task-result`, {
        params: { task_id: taskId },
        headers: { "ailabapi-api-key": config.ailab.apiKey },
        timeout: 30 * 1000,
      });
      data = response.data;
    } catch (error) {
      throw toApiError(error);
    }

    assertProviderOk(data);

    // 0 queued, 1 processing, 2 completed, 3 failed
    if (data.task_status === 2) return data.data;
    if (data.task_status === 3) throw new ApiError(422, data.error_msg || "Image processing failed", "TASK_FAILED");
  }

  throw new ApiError(504, "Image processing timed out");
}

/** base64 image carried by the response (Age & Gender Swap: `result.image`), or undefined. */
export function extractBase64(body) {
  const candidates = [
    body?.result?.image, // Age & Gender Swap
    body?.data?.image_base64,
    body?.data?.binary_data_base64?.[0], // AI Image Extender
    body?.image, // Photo to Painting (top-level base64)
    body?.data?.image, // only counts when it is not a URL
  ];
  return candidates.find((c) => typeof c === "string" && c.length > 32 && !/^https?:/i.test(c));
}

// Result shapes differ per endpoint, so look at the known keys first, then any URL in the result.
export function extractImageUrl(data) {
  const url = data?.image_url || data?.image || data?.images?.[0] || data?.result_url || findUrl(data);
  if (!url || typeof url !== "string") {
    console.error("[ailab] no image url in result, keys:", JSON.stringify(describe(data)));
    throw new ApiError(502, "AILab returned no result image");
  }
  return url;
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

// Shape only (keys), never the payload.
function describe(value, depth = 0) {
  if (Array.isArray(value)) return value.length ? [describe(value[0], depth + 1)] : [];
  if (value && typeof value === "object" && depth < 4) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, describe(v, depth + 1)]));
  }
  return value === null || value === undefined ? String(value) : typeof value;
}

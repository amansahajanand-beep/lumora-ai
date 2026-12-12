import { ApiError } from "../errors.js";
import { detectImageType, postForm, pollTask, extractImageUrl, extractBase64 } from "../ailab/client.js";
import { removeUploads } from "../middlewares/upload.js";
import { saveBase64Result, baseUrlFor } from "../results.js";

/** Checks the uploaded files against the feature's definition. Returns them in AILab's field names. */
function collectFiles(feature, uploaded) {
  const out = [];
  for (const def of feature.files) {
    const file = uploaded?.[def.field]?.[0];
    if (!file) {
      if (def.required) throw new ApiError(400, `Image is required (multipart field "${def.field}")`, "IMAGE_REQUIRED");
      continue;
    }
    const type = detectImageType(file.path);
    if (!type || !def.formats.includes(type)) {
      throw new ApiError(415, `"${def.field}": unsupported image format. Allowed: ${def.formats.join(", ")}`);
    }
    out.push({ field: def.upstream, path: file.path, filename: file.originalname, mimetype: file.mimetype });
  }
  return out;
}

/** Synchronous validation: uploaded files + form fields (preset options of the template win). Throws ApiError 4xx. */
export function prepare({ feature, template, uploaded, body }) {
  const files = collectFiles(feature, uploaded);
  const preset = Object.fromEntries(Object.entries(template.options || {}).map(([k, v]) => [k, String(v)]));
  const fields = feature.options({ ...(body || {}), ...preset });
  return { files, fields };
}

/** Calls AILab and waits for the result. `base` = public base URL for hosted base64 results. */
export async function execute({ feature, template, files, fields, base }) {
  if (feature.run) return feature.run({ files, fields, template }); // external provider -> { video, taskId }
  const created = await postForm(feature.providerPath, files, fields);
  let image;
  let taskId;
  if (created.task_id) {
    taskId = created.task_id;
    console.log(`[ailab] ${template.id} task ${taskId}`);
    image = extractImageUrl(await pollTask(taskId));
  } else if (extractBase64(created)) {
    image = await saveBase64Result(extractBase64(created), base);
  } else if (created.data) {
    image = extractImageUrl(created.data); // provider answered synchronously
  } else {
    throw new ApiError(502, created.error_msg || "AILab did not return a task_id");
  }
  return { image, taskId };
}

/** Runs one feature: validate -> call AILab -> wait for the async task -> { success, image }. */
export const generate = async (req, res) => {
  const { feature, template } = req;
  const startedAt = Date.now();
  try {
    const { files, fields } = prepare({ feature, template, uploaded: req.files, body: req.body });
    const { image, video, taskId } = await execute({ feature, template, files, fields, base: baseUrlFor(req) });

    console.log(`[ailab] ${template.id} ok in ${Date.now() - startedAt}ms`);
    res.json({ success: true, ...(image ? { image } : {}), ...(video ? { video } : {}), ...(taskId ? { task_id: taskId } : {}) });
  } catch (error) {
    const status = error.status || 500;
    console.error(`[ailab] ${template.id} failed (${status}) in ${Date.now() - startedAt}ms: ${error.message}`);
    res.status(status).json({
      success: false,
      error: status === 500 ? "Internal server error" : error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  } finally {
    removeUploads(req);
  }
};

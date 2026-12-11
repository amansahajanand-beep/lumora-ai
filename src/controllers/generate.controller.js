import { ApiError } from "../errors.js";
import { detectImageType, postForm, pollTask, extractImageUrl, extractBase64 } from "../ailab/client.js";
import { removeUploads } from "../middlewares/upload.js";
import { saveBase64Result } from "../results.js";

/** Checks the uploaded files against the feature's definition. Returns them in AILab's field names. */
function collectFiles(feature, req) {
  const out = [];
  for (const def of feature.files) {
    const file = req.files?.[def.field]?.[0];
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

/** Runs one feature: validate -> call AILab -> wait for the async task -> { success, image }. */
export const generate = async (req, res) => {
  const { feature, template } = req;
  const startedAt = Date.now();
  try {
    const files = collectFiles(feature, req);
    // Preset options of the template win over what the client sends.
    const preset = Object.fromEntries(Object.entries(template.options || {}).map(([k, v]) => [k, String(v)]));
    const fields = feature.options({ ...(req.body || {}), ...preset });

    const created = await postForm(feature.providerPath, files, fields);

    let image;
    let taskId;
    if (created.task_id) {
      taskId = created.task_id;
      console.log(`[ailab] ${template.id} task ${taskId}`);
      image = extractImageUrl(await pollTask(taskId));
    } else if (extractBase64(created)) {
      image = await saveBase64Result(extractBase64(created), req);
    } else if (created.data) {
      image = extractImageUrl(created.data); // provider answered synchronously
    } else {
      throw new ApiError(502, created.error_msg || "AILab did not return a task_id");
    }

    console.log(`[ailab] ${template.id} ok in ${Date.now() - startedAt}ms`);
    res.json({ success: true, image, ...(taskId ? { task_id: taskId } : {}) });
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

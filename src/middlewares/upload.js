import fs from "node:fs";
import multer from "multer";
import { config } from "../config.js";
import { ApiError } from "../errors.js";

const cache = new Map();
/** Multer for one feature: only its declared file fields are accepted, stored on disk. */
function build(feature) {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const maxMB = Math.max(...feature.files.map((f) => f.maxMB));

  const upload = multer({
    dest: config.uploadsDir,
    limits: { fileSize: maxMB * 1024 * 1024, files: feature.files.length },
  }).fields(feature.files.map((f) => ({ name: f.field, maxCount: 1 })));

  return (req, res, next) =>
    upload(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") return next(new ApiError(413, `Image is too large (max ${maxMB} MB)`));
      if (err instanceof multer.MulterError) return next(new ApiError(400, `Unexpected file field "${err.field}"`));
      return next(err);
    });
}

/** Deletes every uploaded file of the request (only needed for the upstream call). */
export function removeUploads(req) {
  for (const list of Object.values(req.files || {})) {
    for (const file of list) fs.unlink(file.path, () => {});
  }
}

/** Picks the multer config of req.feature (set by loadTemplate) - built once per feature. */
export const uploadForRequest = (req, res, next) => {
  if (!cache.has(req.feature.id)) cache.set(req.feature.id, build(req.feature));
  return cache.get(req.feature.id)(req, res, next);
};

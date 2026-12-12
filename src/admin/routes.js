import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { FEATURES, featureById } from "../ailab/features.js";
import { detectImageType } from "../ailab/client.js";
import { allCategories, allTemplates, tplOut } from "../catalog.js";
import Category from "../models/Category.js";
import Template from "../models/Template.js";
import { login, requireAdmin } from "./auth.js";
import { spacesEnabled, uploadPublic, removeByUrl } from "../storage.js";

const router = Router();
const SLUG = /^[a-z0-9_]{2,40}$/;
const str = (v) => (typeof v === "string" ? v.trim() : "");

router.post("/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }),
  (req, res) => res.json({ token: login(req.body?.password) }));

router.use(requireAdmin);
router.use((req, res, next) => {
  if (!config.mongoUri || mongoose.connection.readyState !== 1) {
    return next(new ApiError(503, "The dashboard needs MongoDB (MONGODB_URI)", "DB_REQUIRED"));
  }
  return next();
});

router.get("/features", (req, res) => {
  res.json({ data: FEATURES.map(({ id, name, description, params, files }) => ({ id, name, description, params, num_inputs: files.length })) });
});

// ---------- categories ----------
const categoryBody = (b, partial) => {
  const out = {};
  if (!partial || b.name !== undefined) { out.name = str(b.name); if (!out.name) throw new ApiError(400, "name is required"); }
  if (b.subTitle !== undefined) out.subTitle = str(b.subTitle);
  if (b.order !== undefined) out.order = Number(b.order) || 0;
  if (b.active !== undefined) out.active = b.active === true || b.active === "true";
  return out;
};

router.get("/categories", async (req, res) => res.json({ data: await allCategories() }));

router.post("/categories", async (req, res) => {
  const slug = str(req.body?.id);
  if (!SLUG.test(slug)) throw new ApiError(400, "id must be 2-40 chars of a-z, 0-9, _");
  if (await Category.exists({ slug })) throw new ApiError(409, "A category with this id exists");
  await Category.create({ slug, ...categoryBody(req.body || {}) });
  res.status(201).json({ success: true });
});

router.put("/categories/:id", async (req, res) => {
  const r = await Category.updateOne({ slug: req.params.id }, categoryBody(req.body || {}, true));
  if (!r.matchedCount) throw new ApiError(404, "Category not found");
  res.json({ success: true });
});

router.delete("/categories/:id", async (req, res) => {
  if (await Template.exists({ category: req.params.id })) throw new ApiError(409, "Move or delete the templates in this category first");
  const r = await Category.deleteOne({ slug: req.params.id });
  if (!r.deletedCount) throw new ApiError(404, "Category not found");
  res.json({ success: true });
});

// ---------- templates ----------
function checkOptions(feature, options) {
  if (options === undefined || options === null || options === "") return {};
  if (typeof options !== "object" || Array.isArray(options)) throw new ApiError(400, "options must be an object");
  const clean = {};
  for (const [key, raw] of Object.entries(options)) {
    const param = feature.params.find((p) => p.name === key);
    if (!param) throw new ApiError(400, `Unknown option "${key}" for ${feature.name}`);
    if (raw === "" || raw === null || raw === undefined) continue; // empty = not preset
    if (param.type === "select" && !param.options.includes(String(raw))) {
      throw new ApiError(400, `${key} must be one of: ${param.options.join(", ")}`);
    }
    if (param.type === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < (param.min ?? -Infinity) || n > (param.max ?? Infinity)) {
        throw new ApiError(400, `${key} must be a number ${param.min ?? ""}-${param.max ?? ""}`);
      }
      clean[key] = n;
      continue;
    }
    clean[key] = String(raw);
  }
  return clean;
}

async function templateBody(b, partial, current) {
  const out = {};
  if (!partial || b.name !== undefined) { out.name = str(b.name); if (!out.name) throw new ApiError(400, "name is required"); }
  if (b.preview_url !== undefined) {
    const u = str(b.preview_url);
    if (u && !/^(https?:\/\/\S+|\/\S+)$/i.test(u)) throw new ApiError(400, "preview_url must be an http(s) URL");
    out.preview_url = u;
  }
  for (const k of ["tagline", "gender", "aspect_ratio"]) if (b[k] !== undefined) out[k] = str(b[k]);
  if (b.category !== undefined || !partial) {
    out.category = str(b.category);
    if (!(await Category.exists({ slug: out.category }))) throw new ApiError(400, "Unknown category");
  }
  const featureId = b.feature !== undefined || !partial ? str(b.feature) : current.feature;
  const feature = featureById(featureId);
  if (!feature) throw new ApiError(400, `feature must be one of: ${FEATURES.map((f) => f.id).join(", ")}`);
  if (b.feature !== undefined || !partial) out.feature = featureId;
  if (b.options !== undefined || b.feature !== undefined || !partial) {
    out.options = checkOptions(feature, b.options);
    if (feature.id === "video_api" && !out.options.category) throw new ApiError(400, "Remote category id is required for the Video API feature");
  }
  if (b.cost_coins !== undefined || !partial) {
    const n = Number(b.cost_coins);
    if (!Number.isInteger(n) || n < 0) throw new ApiError(400, "cost_coins must be an integer >= 0");
    out.cost_coins = n;
  }
  for (const k of ["order", "min_people"]) if (b[k] !== undefined && b[k] !== "") out[k] = Number(b[k]) || 0;
  if (b.active !== undefined) out.active = b.active === true || b.active === "true";
  return out;
}

router.get("/templates", async (req, res) => res.json({ data: await allTemplates() }));

router.post("/templates", async (req, res) => {
  const slug = str(req.body?.id);
  if (!SLUG.test(slug)) throw new ApiError(400, "id must be 2-40 chars of a-z, 0-9, _");
  if (await Template.exists({ slug })) throw new ApiError(409, "A template with this id exists");
  const doc = await Template.create({ slug, ...(await templateBody(req.body || {}, false)) });
  res.status(201).json({ success: true, data: tplOut(doc.toObject()) });
});

router.put("/templates/:id", async (req, res) => {
  const current = await Template.findOne({ slug: req.params.id }).lean();
  if (!current) throw new ApiError(404, "Template not found");
  await Template.updateOne({ slug: req.params.id }, await templateBody(req.body || {}, true, current));
  res.json({ success: true });
});

router.delete("/templates/:id", async (req, res) => {
  const t = await Template.findOneAndDelete({ slug: req.params.id }).lean();
  if (!t) throw new ApiError(404, "Template not found");
  if (t.preview_url?.startsWith("/templates/")) fs.unlink(path.join(config.publicDir, t.preview_url), () => {});
  else await removeByUrl(t.preview_url);
  res.json({ success: true });
});

// ---------- preview image: public/templates/<id>.<ext> ----------
const previewUpload = multer({ dest: config.uploadsDir, limits: { fileSize: 3 * 1024 * 1024, files: 1 } }).single("image");

router.post("/templates/:id/preview", (req, res, next) => previewUpload(req, res, async (err) => {
  const file = req.file;
  try {
    if (err) throw err.code === "LIMIT_FILE_SIZE" ? new ApiError(413, "Preview is too large (max 3 MB)") : err;
    if (!file) throw new ApiError(400, 'Send the image as multipart field "image"');
    const type = detectImageType(file.path);
    if (!type) throw new ApiError(415, "Preview must be a JPEG, PNG or WebP image");
    const t = await Template.findOne({ slug: req.params.id });
    if (!t) throw new ApiError(404, "Template not found");

    const ext = type === "jpeg" ? "jpg" : type;
    const oldUrl = t.preview_url;
    if (spacesEnabled()) {
      // DigitalOcean Spaces: unique name per upload so CDN/app caches refresh
      t.preview_url = await uploadPublic(file.path, `${t.slug}-${Date.now()}.${ext}`, type);
      if (oldUrl?.startsWith("/templates/")) fs.unlink(path.join(config.publicDir, oldUrl), () => {});
      else await removeByUrl(oldUrl);
    } else {
      const name = `${t.slug}.${ext}`;
      fs.mkdirSync(path.join(config.publicDir, "templates"), { recursive: true });
      fs.copyFileSync(file.path, path.join(config.publicDir, "templates", name));
      if (oldUrl && oldUrl !== `/templates/${name}`) {
        if (oldUrl.startsWith("/templates/")) fs.unlink(path.join(config.publicDir, oldUrl), () => {});
        else await removeByUrl(oldUrl);
      }
      t.preview_url = `/templates/${name}`;
    }
    await t.save();
    res.json({ success: true, preview_url: t.preview_url });
  } catch (e) {
    next(e);
  } finally {
    if (file) fs.unlink(file.path, () => {});
  }
}));

export default router;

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
import deviceRoutes from "./devices.js";
import rewardRoutes from "./rewards.js";
import ApiUser from "../models/ApiUser.js";
import { newKey } from "../v1/keys.js";
import { fetchRemoteCatalog, getJson, testConnection } from "../video/client.js";
import { previewMainCategories, importMainCategories } from "../video/categories.js";
import { previewMainTemplates, importMainTemplates, syncMainTemplates } from "../video/templates.js";
import VideoTask from "../models/VideoTask.js";
import { reconcileTasks } from "../video/tasks.js";
import { downloadVideo } from "../video/mytrendApi.js";
import { spacesEnabled, uploadPublic, removeByUrl } from "../storage.js";

const router = Router();
const SLUG = /^[a-z0-9_]{2,40}$/;
const str = (v) => (typeof v === "string" ? v.trim() : "");

router.post("/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }),
  (req, res) => res.json({ token: login(req.body?.password) }));

router.use(requireAdmin);

// Mytrend connection test (admin only, does not need MongoDB). Returns a sanitized summary, never the key.
router.get("/video/test", async (req, res) => res.json(await testConnection()));

router.use((req, res, next) => {
  if (!config.mongoUri || mongoose.connection.readyState !== 1) {
    return next(new ApiError(503, "The dashboard needs MongoDB (MONGODB_URI)", "DB_REQUIRED"));
  }
  return next();
});

// ---------- app devices: balance lookup, give / take coins, history ----------
router.use(deviceRoutes);
router.use(rewardRoutes);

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
  const wanted = str(req.body?.id);
  if (!SLUG.test(wanted)) throw new ApiError(400, "id must be 2-40 chars of a-z, 0-9, _");
  // The id is the API key of a template, so it must stay unique: when it is taken, add _2, _3 ... instead of failing.
  let slug = wanted;
  for (let n = 2; await Template.exists({ slug }); n++) slug = `${wanted.slice(0, 40 - String(n).length - 1)}_${n}`;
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

// Step 3: Mytrend video templates of the MAIN categories (private / 18+ never imported). Nothing is written by the preview.
const REMOTE_CATEGORY = /^[A-Za-z0-9_-]{1,40}$/;
router.get("/video/templates/preview", async (req, res) => {
  const category = str(req.query.category);
  if (category && !REMOTE_CATEGORY.test(category)) throw new ApiError(400, "invalid category");
  res.json({ success: true, ...(await previewMainTemplates({ category: category || undefined })) });
});

router.post("/video/templates/import", async (req, res) => {
  const { category, ids, cost_coins, activate } = req.body || {};
  if (category !== undefined && (typeof category !== "string" || !REMOTE_CATEGORY.test(category))) throw new ApiError(400, "invalid category");
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((i) => typeof i !== "string"))) throw new ApiError(400, "ids must be an array of template ids");
  res.json({ success: true, ...(await importMainTemplates({ category, ids, cost_coins, activate: activate === true || activate === "true" })) });
});

router.post("/video/templates/sync", async (req, res) => {
  const { apply, deactivate_missing } = req.body || {};
  res.json({ success: true, ...(await syncMainTemplates({ apply: apply === true, deactivate_missing: deactivate_missing === true })) });
});

// Plays a Mytrend preview inside the admin page. Mytrend serves previews over plain http, which an https page cannot
// load directly, so the server fetches it. Admin-only, and only Mytrend's own preview paths are fetched (no open proxy).
router.get("/video/preview", async (req, res, next) => {
  const tmp = path.join(config.uploadsDir, `preview-proxy-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`);
  try {
    let u;
    try { u = new URL(str(req.query.url)); } catch { throw new ApiError(400, "invalid url"); }
    if (!config.video.origin || u.origin !== config.video.origin || !/^\/v1\/templates\/[A-Za-z0-9_.-]{1,64}\/preview$/.test(u.pathname) || u.search) {
      throw new ApiError(400, "Only Mytrend preview links can be played here");
    }
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    await downloadVideo(u.href, tmp, { maxBytes: 40 * 1024 * 1024, timeout: 30 * 1000, maxRedirects: 0, minBytes: 256 });
    res.type("video/mp4").setHeader("Cache-Control", "private, max-age=300");
    res.sendFile(tmp, (err) => { fs.rm(tmp, { force: true }, () => {}); if (err && !res.headersSent) next(err); });
  } catch (e) {
    fs.rm(tmp, { force: true }, () => {});
    next(e);
  }
});

// Step 4-7: Mytrend video tasks (read-only list + a safe reconcile). Never shows photos, keys or Mytrend links.
const taskRow = (t) => ({
  task_id: t.task_id, device_id: t.device_id, template: t.template, remote: `${t.remote_category || ""}/${t.remote_template || ""}`, faces: t.faces,
  status: t.status, stage: t.stage || "", progress: t.progress || 0, message: t.message || "",
  cost: t.cost, charged: Boolean(t.charged), refunded: Boolean(t.refunded), refund_done: Boolean(t.refund_done),
  consent: { age: t.consent?.age_confirmed === true && (t.faces !== 2 || t.consent?.age_confirmed_2 === true), rights: t.consent?.rights_confirmed === true && (t.faces !== 2 || t.consent?.rights_confirmed_2 === true), at: t.consent?.confirmed_at || null },
  error: t.status === "failed" ? { code: t.error_code, category: t.error_category, message: t.error_message, can_retry: t.can_retry } : null,
  video_url: t.video_url || null, video_bytes: t.video_bytes || null, attempts: t.attempts || 0,
  created_at: t.createdAt, completed_at: t.completed_at || null,
});

router.get("/video/tasks", async (req, res) => {
  const status = str(req.query.status);
  if (status && !["queued", "processing", "completed", "failed"].includes(status)) throw new ApiError(400, "invalid status");
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const counts = Object.fromEntries((await VideoTask.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }])).map((r) => [r._id, r.n]));
  const rows = await VideoTask.find(status ? { status } : {}).sort({ createdAt: -1 }).limit(limit).lean();
  res.json({ success: true, counts, data: rows.map(taskRow) });
});

router.post("/video/tasks/reconcile", async (req, res) => {
  res.json({ success: true, ...(await reconcileTasks()) });
});

// ---------- API users (external platforms calling /v1 with X-API-Key) ----------
const apiUserOut = (u) => ({
  id: u.key_id, name: u.name, key_preview: `lumo_${u.key_id}_…`, credits: u.credits, active: u.active,
  requests: u.requests || 0, last_used_at: u.last_used_at || null, created_at: u.createdAt,
});
const credits = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ApiError(400, "credits must be an integer >= 0");
  return n;
};

router.get("/api-users", async (req, res) => {
  res.json({ data: (await ApiUser.find().sort({ createdAt: -1 }).lean()).map(apiUserOut) });
});

router.post("/api-users", async (req, res) => {
  const name = str(req.body?.name);
  if (!name) throw new ApiError(400, "name is required");
  const { key, key_id, secret_hash } = newKey();
  const u = await ApiUser.create({ name, key_id, secret_hash, credits: req.body?.credits === undefined ? 0 : credits(req.body.credits) });
  res.status(201).json({ success: true, key, data: apiUserOut(u.toObject()) }); // the key is shown only now
});

router.put("/api-users/:id", async (req, res) => {
  const b = req.body || {};
  const set = {};
  const inc = {};
  if (b.name !== undefined) { set.name = str(b.name); if (!set.name) throw new ApiError(400, "name is required"); }
  if (b.active !== undefined) set.active = b.active === true || b.active === "true";
  if (b.credits !== undefined) set.credits = credits(b.credits);          // set the balance
  if (b.add_credits !== undefined) { const n = Number(b.add_credits); if (!Number.isInteger(n)) throw new ApiError(400, "add_credits must be an integer"); inc.credits = n; }
  const update = { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(inc).length ? { $inc: inc } : {}) };
  if (!Object.keys(update).length) throw new ApiError(400, "Nothing to update");
  // never let a top-up/deduction push the balance below zero
  const filter = { key_id: req.params.id, ...(inc.credits < 0 ? { credits: { $gte: -inc.credits } } : {}) };
  const u = await ApiUser.findOneAndUpdate(filter, update, { returnDocument: "after", lean: true });
  if (!u) throw new ApiError(404, "API user not found (or balance too low for that deduction)");
  res.json({ success: true, data: apiUserOut(u) });
});

router.delete("/api-users/:id", async (req, res) => {
  const r = await ApiUser.deleteOne({ key_id: req.params.id });
  if (!r.deletedCount) throw new ApiError(404, "API user not found");
  res.json({ success: true });
});

// ---------- import the external video platform catalog ----------
const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
const titleOf = (s) => String(s).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// Raw JSON of the video platform (to see its real format). ?category=dance -> that category's templates.
router.get("/video/raw", async (req, res) => {
  const category = str(req.query.category);
  if (category && !/^[a-z0-9_]{1,40}$/.test(category)) throw new ApiError(400, "invalid category");
  res.json(await getJson(category ? `/v1/categories/${category}/templates` : "/v1/categories?section=main"));
});

// Step 2: Mytrend main categories only (private / 18+ never imported). Categories only: no templates.
router.get("/video/categories/preview", async (req, res) => {
  res.json({ success: true, ...(await previewMainCategories()) });
});

router.post("/video/categories/import", async (req, res) => {
  const ids = req.body?.ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((i) => typeof i !== "string"))) throw new ApiError(400, "ids must be an array of category ids");
  res.json({ success: true, ...(await importMainCategories({ ids })) });
});

router.post("/video/import", async (req, res) => {
  const cost = req.body?.cost_coins === undefined ? 20 : Number(req.body.cost_coins);
  if (!Number.isInteger(cost) || cost < 0) throw new ApiError(400, "cost_coins must be an integer >= 0");
  const remote = await fetchRemoteCatalog();
  let categories = 0;
  let templates = 0;
  let skipped = 0;
  let order = await Template.countDocuments();
  for (const rc of remote) {
    const catSlug = slugOf(rc.id);
    if (!SLUG.test(catSlug)) { skipped++; continue; }
    if (!(await Category.exists({ slug: catSlug }))) {
      await Category.create({ slug: catSlug, name: rc.name || titleOf(rc.id), order: await Category.countDocuments() });
      categories++;
    }
    // a category without a template list still gets one template that uses the remote default
    for (const rt of rc.templates.length ? rc.templates : [{ id: "", name: "", preview: "" }]) {
      const slug = slugOf(rt.id ? `${catSlug}_${rt.id}` : catSlug);
      if (!SLUG.test(slug) || (await Template.exists({ slug }))) { skipped++; continue; }
      const preview = typeof rt.preview === "string" && /^https?:\/\/\S+$/i.test(rt.preview) ? rt.preview : "";
      await Template.create({
        slug, name: rt.name || titleOf(rt.id || rc.id), category: catSlug, feature: "video_api", cost_coins: cost,
        options: { category: rc.id, ...(rt.id && /^[A-Za-z0-9_.-]{1,64}$/.test(rt.id) ? { template: rt.id } : {}) },
        preview_url: preview, order: order++,
      });
      templates++;
    }
  }
  res.json({ success: true, categories, templates, skipped });
});

export default router;

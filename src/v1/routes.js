import crypto from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import * as cat from "../catalog.js";
import { featureById } from "../ailab/features.js";
import { uploadForRequest, removeUploads } from "../middlewares/upload.js";
import { prepare, execute } from "../controllers/generate.controller.js";
import { baseUrlFor } from "../results.js";
import ApiUser from "../models/ApiUser.js";
import ApiTask from "../models/ApiTask.js";
import { requireApiKey } from "./keys.js";

const router = Router();
const publicLimit = rateLimit({
  windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
  handler: (req, res, next) => next(new ApiError(429, "Too many requests", "RATE_LIMITED")),
});

router.use((req, res, next) => {
  if (!config.mongoUri || mongoose.connection.readyState !== 1) {
    return next(new ApiError(503, "API unavailable (database not connected)", "DB_REQUIRED"));
  }
  return next();
});
// Public catalog (read-only, same data as /api/categories): no key, limited per IP.
router.use(["/categories"], (req, res, next) => (req.method === "GET" && !req.path.endsWith("/generate") ? publicLimit(req, res, next) : next()));
router.get("/categories", async (req, res) => {
  res.json({ categories: (await cat.listCategories()).map((c) => ({ id: c.id, name: c.name, count: c.imageCount })) });
});

router.get("/categories/:category/templates", async (req, res) => {
  if (!(await cat.listCategories()).some((c) => c.id === req.params.category)) {
    throw new ApiError(404, "Category not found", "CATEGORY_NOT_FOUND");
  }
  const list = await cat.listTemplates(req.params.category);
  res.json({ templates: list.map((t) => cat.toDto(t, req)).map(({ endpoint, ...t }) => t) });
});

router.use(requireApiKey);
router.use(rateLimit({
  windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => req.apiUser.key_id,
  handler: (req, res, next) => next(new ApiError(429, "Too many requests", "RATE_LIMITED")),
}));

const taskOut = (t) => ({
  task_id: t.task_id, status: t.status, category: t.category, template: t.template,
  ...(t.status === "succeeded" ? { ...(t.image ? { image: t.image } : {}), ...(t.video ? { video: t.video } : {}) } : {}),
  ...(t.status === "failed" ? { error: { code: t.error_code || "GENERATION_FAILED", message: t.error } } : {}),
  created_at: t.createdAt,
});



/** :category (+ optional ?template=<id>; default = first active template of the category). */
async function pickTemplate(req, res, next) {
  const category = req.params.category;
  if (!(await cat.listCategories()).some((c) => c.id === category)) {
    return next(new ApiError(404, "Category not found", "CATEGORY_NOT_FOUND"));
  }
  const list = await cat.listTemplates(category);
  const wanted = typeof req.query.template === "string" ? req.query.template : "";
  const template = wanted ? list.find((t) => t.id === wanted) : list[0];
  if (!template) {
    return next(wanted
      ? new ApiError(404, `Template "${wanted}" is not in category "${category}"`, "TEMPLATE_NOT_FOUND")
      : new ApiError(404, "This category has no templates", "NO_TEMPLATES"));
  }
  req.template = template;
  req.feature = featureById(template.feature);
  return next();
}

router.post("/categories/:category/generate", pickTemplate, uploadForRequest, async (req, res, next) => {
  const { template, feature, apiUser } = req;
  let started = false;
  try {
    const { files, fields } = prepare({ feature, template, uploaded: req.files, body: req.body }); // 4xx now, not later
    const cost = template.cost_coins;
    const charged = await ApiUser.findOneAndUpdate(
      { _id: apiUser._id, credits: { $gte: cost } }, { $inc: { credits: -cost } }, { returnDocument: "after", lean: true });
    if (!charged) throw Object.assign(new ApiError(402, "Not enough credits", "INSUFFICIENT_CREDITS"), { required: cost });

    const task = await ApiTask.create({
      task_id: crypto.randomUUID(), key_id: apiUser.key_id, category: req.params.category, template: template.id, cost,
    });
    started = true;
    const base = baseUrlFor(req);
    res.status(202).json({ ...taskOut(task), cost, credits: charged.credits });

    // Runs in the background; the client polls GET /v1/generate/:task_id.
    execute({ feature, template, files, fields, base })
      .then(({ image, video }) => ApiTask.updateOne({ _id: task._id }, { status: "succeeded", ...(image ? { image } : {}), ...(video ? { video } : {}) }))
      .catch(async (e) => {
        console.error(`[v1] ${template.id} task ${task.task_id} failed: ${e.message}`);
        await ApiTask.updateOne({ _id: task._id }, {
          status: "failed", error: e.status && e.status !== 500 ? e.message : "Generation failed", error_code: e.code || "GENERATION_FAILED",
        });
        await ApiUser.updateOne({ _id: apiUser._id }, { $inc: { credits: cost } }); // refund
      })
      .catch((e) => console.error("[v1] task bookkeeping failed:", e))
      .finally(() => removeUploads(req));
  } catch (e) {
    if (!started) removeUploads(req);
    next(e);
  }
});

router.get("/generate/:task_id", async (req, res) => {
  const task = await ApiTask.findOne({ task_id: req.params.task_id, key_id: req.apiUser.key_id }).lean();
  if (!task) throw new ApiError(404, "Task not found", "TASK_NOT_FOUND");
  res.json(taskOut(task));
});

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  const status = err.status || (err.type === "entity.parse.failed" ? 400 : 500);
  if (status === 500) console.error("v1 error:", err);
  res.status(status).json({
    error: { code: err.code || "ERROR", message: status === 500 ? "Internal server error" : err.message, ...(err.required !== undefined ? { required: err.required } : {}) },
  });
});

/** On startup: tasks that were running when the server stopped can never finish -> fail + refund. */
export async function failStaleTasks() {
  for (const t of await ApiTask.find({ status: "processing" }).lean()) {
    await ApiTask.updateOne({ _id: t._id }, { status: "failed", error: "Server restarted, please retry", error_code: "SERVER_RESTARTED" });
    await ApiUser.updateOne({ key_id: t.key_id }, { $inc: { credits: t.cost } });
  }
}

export async function ensureV1Indexes() {
  await Promise.all([ApiUser.createIndexes(), ApiTask.createIndexes()]);
}

export default router;

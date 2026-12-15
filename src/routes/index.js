import { Router } from "express";
import { uploadForRequest } from "../middlewares/upload.js";
import { loadTemplate, loadTemplateOf } from "../middlewares/loadTemplate.js";
import { spendTokens } from "../middlewares/spendTokens.js";
import { mockAi, mockAiFree } from "../middlewares/mockAi.js";
import { generate } from "../controllers/generate.controller.js";
import * as catalog from "../controllers/catalog.controller.js";
import { registerDevice } from "../controllers/device.controller.js";
import { registerLimit } from "../middlewares/registerLimit.js";

const router = Router();

// Catalog (managed from /admin)
router.get("/categories", catalog.listCategories);
router.get("/categories/:id", catalog.getCategory);
router.get("/images", catalog.listImages);
router.get("/images/:id", catalog.getImage);

// Separate families: /api/image/... (photos) and /api/video/... (videos). Same shapes, different templates.
for (const kind of ["image", "video"]) {
  const c = catalog.catalogFor(kind);
  router.get(`/${kind}/categories`, c.listCategories);
  router.get(`/${kind}/categories/:id`, c.getCategory);
  router.get(`/${kind}/templates`, c.listTemplates);
  router.get(`/${kind}/templates/:id`, c.getTemplate);
  router.post(`/${kind}/templates/:id/generate`, loadTemplateOf(kind), uploadForRequest, mockAiFree, spendTokens, mockAi, generate);
}

// Tokens
router.post("/register-device", registerLimit, registerDevice);
router.post("/check-free-limit", registerLimit, registerDevice); // alias, same as the hair API

// Older shared route, kept so existing apps keep working: accepts a template of either type.
// (the template decides the provider, preset and price)
// loadTemplate -> upload -> mockAiFree -> spendTokens -> mockAi -> AILab
router.post("/templates/:id/generate", loadTemplate, uploadForRequest, mockAiFree, spendTokens, mockAi, generate);

export default router;

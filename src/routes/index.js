import { Router } from "express";
import { uploadForRequest } from "../middlewares/upload.js";
import { loadTemplate } from "../middlewares/loadTemplate.js";
import { spendTokens } from "../middlewares/spendTokens.js";
import { mockAi, mockAiFree } from "../middlewares/mockAi.js";
import { generate } from "../controllers/generate.controller.js";
import * as catalog from "../controllers/catalog.controller.js";
import { registerDevice } from "../controllers/device.controller.js";

const router = Router();

// Catalog (managed from /admin)
router.get("/categories", catalog.listCategories);
router.get("/categories/:id", catalog.getCategory);
router.get("/images", catalog.listImages);
router.get("/images/:id", catalog.getImage);

// Tokens
router.post("/register-device", registerDevice);
router.post("/check-free-limit", registerDevice); // alias, same as the hair API

// Generation: ONE route for every template (the template decides the AILab API, preset and price).
// loadTemplate -> upload -> mockAiFree -> spendTokens -> mockAi -> AILab
router.post("/templates/:id/generate", loadTemplate, uploadForRequest, mockAiFree, spendTokens, mockAi, generate);

export default router;

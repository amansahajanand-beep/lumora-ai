import { Router } from "express";
import { uploadForRequest } from "../middlewares/upload.js";
import { loadTemplate, loadTemplateOf } from "../middlewares/loadTemplate.js";
import { spendTokens } from "../middlewares/spendTokens.js";
import { mockAi, mockAiFree } from "../middlewares/mockAi.js";
import { generate } from "../controllers/generate.controller.js";
import * as catalog from "../controllers/catalog.controller.js";
import { registerDevice } from "../controllers/device.controller.js";
import { registerLimit } from "../middlewares/registerLimit.js";
import { addCoins, requireWalletKey, walletLimit } from "../wallet.js";
import { adReward, rewardConfig } from "../ads/rewards.js";
import { videoApiGenerate, taskStatus, listTasks } from "../controllers/video.controller.js";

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
  router.post(`/${kind}/templates/:id/generate`, loadTemplateOf(kind), uploadForRequest, mockAiFree, videoApiGenerate, spendTokens, mockAi, generate);
}

// Mytrend video tasks: status of a started video (owned by the device_id that started it)
router.get("/video/tasks", listTasks);
router.get("/video/tasks/:task_id", taskStatus);

// Rewarded ads: the app reads the offer; AdMob calls the SSV callback after the ad is watched.
router.get("/ads/reward-config", rewardConfig);
router.get("/ads/reward", adReward);

// The app adds coins to a device (X-API-Key = WALLET_API_KEY, capped per request and per day)
router.post("/v1/wallet/coins", walletLimit, requireWalletKey, addCoins);

// Tokens
router.post("/register-device", registerLimit, registerDevice);
router.post("/check-free-limit", registerLimit, registerDevice); // alias, same as the hair API

// Older shared route, kept so existing apps keep working: accepts a template of either type.
// (the template decides the provider, preset and price)
// loadTemplate -> upload -> mockAiFree -> spendTokens -> mockAi -> AILab
router.post("/templates/:id/generate", loadTemplate, uploadForRequest, mockAiFree, videoApiGenerate, spendTokens, mockAi, generate);

export default router;

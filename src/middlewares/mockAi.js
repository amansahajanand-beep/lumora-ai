import { config } from "../config.js";
import { removeUploads } from "./upload.js";

/**
 * Test mode: with MOCK_AI=true AILab is NOT called and a fixed image comes back in the normal
 * response shape. Tokens are still charged unless MOCK_AI_FREE=true.
 * Route order: upload -> mockAiFree -> spendTokens -> mockAi -> controller.
 */
const imageUrl = (req) => {
  const configured = config.mockAiImage;
  if (/^https?:\/\//i.test(configured)) return configured;
  const base = config.cdnBase || `${(req.get("x-forwarded-proto") || req.protocol).split(",")[0]}://${req.get("host")}`;
  return `${base}${configured}`;
};

const respond = (req, res) => {
  removeUploads(req);
  console.log(`[mock-ai] ${req.method} ${req.originalUrl} -> mockup image (no AI call)`);
  return res.json({ success: true, image: imageUrl(req), mock: true });
};

export const mockAi = (req, res, next) => (config.mockAi ? respond(req, res) : next());
export const mockAiFree = (req, res, next) => (config.mockAi && config.mockAiFree ? respond(req, res) : next());

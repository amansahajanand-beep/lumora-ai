import { findTemplate } from "../catalog.js";
import { featureById } from "../ailab/features.js";
import { ApiError } from "../errors.js";

/** :id -> req.template + req.feature. Inactive or unknown templates are 404. */
export const loadTemplate = async (req, res, next) => {
  const template = await findTemplate(req.params.id);
  const feature = template && featureById(template.feature);
  if (!feature) return next(new ApiError(404, "Template not found", "TEMPLATE_NOT_FOUND"));
  req.template = template;
  req.feature = feature;
  return next();
};

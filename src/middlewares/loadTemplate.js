import { findTemplate } from "../catalog.js";
import { featureById, kindOf } from "../ailab/features.js";
import { ApiError } from "../errors.js";

/**
 * :id -> req.template + req.feature. Inactive or unknown templates are 404.
 * kind = "image" | "video" only accepts templates of that type (a template of the other type is a 404 that says where to go).
 */
export const loadTemplateOf = (kind) => async (req, res, next) => {
  const template = await findTemplate(req.params.id);
  const feature = template && featureById(template.feature);
  if (!feature) return next(new ApiError(404, "Template not found", "TEMPLATE_NOT_FOUND"));
  if (kind && kindOf(feature) !== kind) {
    const other = kindOf(feature);
    return next(new ApiError(404, `"${template.id}" is a ${other} template. Use /api/${other}/templates/${template.id}/generate`, "WRONG_TEMPLATE_TYPE"));
  }
  req.template = template;
  req.feature = feature;
  return next();
};

export const loadTemplate = loadTemplateOf(undefined);

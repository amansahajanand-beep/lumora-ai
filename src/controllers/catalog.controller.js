import * as cat from "../catalog.js";
import { ApiError } from "../errors.js";

/** Catalog handlers. kind = "image" | "video" serves only that type; undefined serves everything (the older /api/images routes). */
export const catalogFor = (kind) => ({
  listCategories: async (req, res) => {
    res.json({ data: await cat.listCategories(kind) });
  },

  getCategory: async (req, res) => {
    const category = (await cat.listCategories(kind)).find((c) => c.id === req.params.id);
    if (!category) throw new ApiError(404, "Category not found", "CATEGORY_NOT_FOUND");
    res.json({ data: category });
  },

  listTemplates: (req, res) => listTemplatesOf(kind, req, res),

  getTemplate: async (req, res) => {
    const template = await cat.findTemplate(req.params.id, kind);
    if (!template) throw new ApiError(404, `${kind ? kind[0].toUpperCase() + kind.slice(1) : "Image"} template not found`, "TEMPLATE_NOT_FOUND");
    res.json({ data: cat.toDto(template, req) });
  },
});

export const { listCategories, getCategory } = catalogFor(undefined);

export const listImages = (req, res) => listTemplatesOf(undefined, req, res);

async function listTemplatesOf(kind, req, res) {
  const { category } = req.query;
  if (category && !(await cat.listCategories(kind)).some((c) => c.id === category)) {
    throw new ApiError(404, "Category not found", "CATEGORY_NOT_FOUND");
  }

  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new ApiError(400, "page must be >= 1 and limit must be 1-50", "VALIDATION_ERROR");
  }

  const all = await cat.listTemplates(category, kind);
  const totalPages = Math.max(1, Math.ceil(all.length / limit));
  const items = all.slice((page - 1) * limit, page * limit).map((t) => cat.toDto(t, req));

  res.json({
    data: items,
    pagination: {
      currentPage: page, limit, totalCount: all.length, totalPages,
      hasNextPage: page < totalPages, hasPrevPage: page > 1,
      nextPage: page < totalPages ? page + 1 : null, prevPage: page > 1 ? page - 1 : null,
    },
  });
};

export const getImage = async (req, res) => {
  const template = await cat.findTemplate(req.params.id);
  if (!template) throw new ApiError(404, "Image not found", "IMAGE_NOT_FOUND");
  res.json({ data: cat.toDto(template, req) });
};

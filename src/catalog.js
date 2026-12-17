import fs from "node:fs";
import { config } from "./config.js";
import { FEATURES, featureById, kindOf } from "./ailab/features.js";
import Category from "./models/Category.js";
import Template from "./models/Template.js";

/**
 * Catalog source:
 *  - MongoDB configured -> categories/templates live in the database, managed from /admin.
 *    On first start the collections are seeded from data/lumora_ai_tools.json.
 *  - no MongoDB -> the JSON file is served read-only (admin disabled).
 */
const useDb = () => Boolean(config.mongoUri);

let jsonCache;
function fromJson() {
  if (jsonCache) return jsonCache;
  const json = JSON.parse(fs.readFileSync(config.seedFile, "utf8"));
  const categories = [];
  const templates = [];
  (json.categories || []).forEach((c, ci) => {
    categories.push({ id: c.id, name: c.name, subTitle: c.subTitle || "", order: ci });
    (c.templates || []).forEach((t, ti) => {
      if (!featureById(t.feature)) throw new Error(`Template "${t.id}" uses unknown feature "${t.feature}"`);
      templates.push({ ...t, category: c.id, options: t.options || {}, order: ti, active: true });
    });
  });
  return (jsonCache = { categories, templates });
}

const catOut = (c) => ({ id: c.slug, name: c.name, subTitle: c.subTitle || "", order: c.order ?? 0, active: c.active !== false });
export const tplOut = (t) => ({
  id: t.slug, name: t.name, tagline: t.tagline || "", category: t.category, feature: t.feature,
  options: t.options || {}, cost_coins: t.cost_coins, preview_url: t.preview_url || "",
  gender: t.gender || "all", min_people: t.min_people ?? 1, aspect_ratio: t.aspect_ratio || "9:16",
  order: t.order ?? 0, active: t.active !== false,
  // Mytrend video details (video templates only, so AILab responses are unchanged)
  ...(t.feature === "video_api" ? { duration_s: t.duration_s ?? null, width: t.width ?? null, height: t.height ?? null, slot_labels: t.slot_labels || [] } : {}),
});

const sortFn = (a, b) => (a.order - b.order) || String(a.name).localeCompare(b.name);

/** Everything, including inactive ones (admin). */
export async function allCategories() {
  if (!useDb()) return fromJson().categories.map((c) => ({ ...c, active: true }));
  return (await Category.find().lean()).map(catOut).sort(sortFn);
}
export async function allTemplates() {
  if (!useDb()) return fromJson().templates.map(tplOut);
  return (await Template.find().lean()).map(tplOut).sort(sortFn);
}

/** What the app sees: active only. */
const typeOf = (t) => kindOf(featureById(t.feature));

/** kind = "image" | "video" limits the result to that type; categories with no template of it are left out. */
export async function listCategories(kind) {
  const [cats, tpls] = await Promise.all([allCategories(), allTemplates()]);
  return cats.filter((c) => c.active).map((c) => ({
    id: c.id, name: c.name, subTitle: c.subTitle,
    imageCount: tpls.filter((t) => t.active && t.category === c.id && (!kind || typeOf(t) === kind)).length,
  })).filter((c) => !kind || c.imageCount > 0);
}
export async function listTemplates(category, kind) {
  return (await allTemplates()).filter((t) => t.active && (!category || t.category === category) && (!kind || typeOf(t) === kind));
}
export async function findTemplate(id, kind) {
  return (await listTemplates(undefined, kind)).find((t) => t.id === id) || null;
}

/** Public shape: no preset options, a POST endpoint, and how many photos the screen should collect. */
export function toDto(template, req) {
  const { options, active, order, ...rest } = template; // eslint-disable-line no-unused-vars
  const feature = featureById(template.feature);
  let preview = rest.preview_url || "";
  const external = /^https?:\/\//i.test(preview) && !/YOUR-CDN/i.test(preview); // Spaces / remote URLs stay as they are
  const pathOnly = external ? "" : preview.replace(/^https?:\/\/[^/]+/i, "");
  const base = config.cdnBase || (req ? `${(req.get("x-forwarded-proto") || req.protocol).split(",")[0]}://${req.get("host")}` : "");
  // Fields the app still has to send itself (not fixed by the preset).
  const fields = (feature?.params || []).filter((p) => !(p.name in (options || {}))).map((p) => p.name);
  const type = kindOf(feature);
  return {
    ...rest,
    type, // "image" or "video"
    preview_url: pathOnly ? `${base}${pathOnly}` : preview,
    endpoint: `/api/${type}/templates/${template.id}/generate`,
    num_inputs: feature?.files.length ?? 1,
    fields,
  };
}

/** First start with an empty database: load the JSON file. Never overwrites existing data. */
export async function seedCatalog() {
  if (!useDb()) { fromJson(); return; }
  if ((await Category.estimatedDocumentCount()) > 0 || (await Template.estimatedDocumentCount()) > 0) return;
  const { categories, templates } = fromJson();
  await Category.insertMany(categories.map((c) => ({ slug: c.id, name: c.name, subTitle: c.subTitle, order: c.order })));
  await Template.insertMany(templates.map((t) => ({
    slug: t.id, name: t.name, tagline: t.tagline, category: t.category, feature: t.feature, options: t.options,
    cost_coins: t.cost_coins, preview_url: t.preview_url.replace(/^https?:\/\/[^/]+/i, ""), gender: t.gender,
    min_people: t.min_people, aspect_ratio: t.aspect_ratio, order: t.order,
  })));
  console.log(`Catalog seeded from ${config.seedFile}: ${categories.length} categories, ${templates.length} templates`);
}

export { FEATURES };

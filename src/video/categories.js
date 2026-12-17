import Category from "../models/Category.js";
import { fetchMainCategories } from "./client.js";

// Imports the MAIN (public) categories of the Mytrend video API into the Admin Panel's categories.
// Mytrend only: no AILab credentials, endpoints or fallback are used here.
//  - the list is read live from GET /v1/categories?section=main (nothing is hardcoded)
//  - private / adult / 18+ entries are dropped by fetchMainCategories()
//  - existing categories are never modified (admin edits to name, order or active are kept)
//  - the slug rule is the same as the existing "Import from video platform", so earlier imports match

const SLUG = /^[a-z0-9_]{2,40}$/;
export const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
export const titleOf = (s) => String(s).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Fetches the main categories and marks which ones already exist locally. Writes nothing. */
export async function previewMainCategories() {
  const { categories, excluded } = await fetchMainCategories();
  const slugs = categories.map((c) => slugOf(c.id));
  const present = new Set((await Category.find({ slug: { $in: slugs } }, { slug: 1 }).lean()).map((c) => c.slug));
  const seen = new Set();
  const items = categories.map((c) => {
    const slug = slugOf(c.id);
    const invalid = !SLUG.test(slug);
    const duplicate = !invalid && seen.has(slug);
    seen.add(slug);
    return {
      id: c.id, slug, name: c.name || titleOf(c.id), templates: c.count,
      status: invalid ? "invalid" : duplicate ? "duplicate" : present.has(slug) ? "exists" : "new",
    };
  });
  return { items, excluded_private: excluded };
}

/**
 * Creates the categories that do not exist yet. Safe to repeat: each category is an atomic upsert on its slug,
 * so a repeated or concurrent import can never create a duplicate.
 * @param ids optional list of remote ids; only those are imported (default: every new main category)
 */
export async function importMainCategories({ ids } = {}) {
  const { items, excluded_private } = await previewMainCategories();
  const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  const selected = wanted ? items.filter((i) => wanted.has(i.id)) : items;

  const last = await Category.findOne({}, { order: 1 }).sort({ order: -1 }).lean();
  let order = last ? (last.order ?? 0) + 1 : 0;
  const created = [];
  const existing = [];
  const skipped = [];
  for (const item of selected) {
    if (item.status === "invalid" || item.status === "duplicate") { skipped.push({ id: item.id, reason: item.status }); continue; }
    if (item.status === "exists") { existing.push(item.id); continue; }
    const r = await Category.updateOne(
      { slug: item.slug },
      { $setOnInsert: { slug: item.slug, name: item.name, subTitle: "", order, active: true } },
      { upsert: true }
    );
    if (r.upsertedCount) { created.push({ id: item.id, slug: item.slug, name: item.name, order }); order++; }
    else existing.push(item.id); // created by someone else a moment ago
  }
  const unknown = wanted ? [...wanted].filter((id) => !items.some((i) => i.id === id)) : [];
  console.log(`[video] category import: fetched ${items.length}, created ${created.length}, existing ${existing.length}, skipped ${skipped.length}, excluded private ${excluded_private.length}`);
  return { fetched: items.length, created, existing, skipped, excluded_private, not_found: unknown };
}

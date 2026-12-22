// Import a category + templates into the database (upsert by slug, safe to re-run; nothing is deleted).
// Usage: node scripts/import-catalog.js [file] [--dry-run]
//   default file: data/woman_hairstyles_templates.json
// File format: { "category": { id, name, subTitle }, "templates": [ { id, name, tagline, category, feature, options, cost_coins, preview_url, gender, min_people, aspect_ratio, order } ] }
import fs from "node:fs";
import { config } from "../src/config.js";
import { connectDB, disconnectDB } from "../src/db.js";
import { featureById } from "../src/ailab/features.js";
import Category from "../src/models/Category.js";
import Template from "../src/models/Template.js";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const file = args.find((a) => !a.startsWith("--")) || "data/woman_hairstyles_templates.json";

if (!config.mongoUri) { console.error("MONGODB_URI is not set in .env"); process.exit(1); }
const { category, templates } = JSON.parse(fs.readFileSync(file, "utf8"));

const bad = templates.filter((t) => !featureById(t.feature));
if (bad.length) { console.error(`Unknown feature in: ${bad.map((t) => t.id).join(", ")}`); process.exit(1); }

await connectDB();
try {
  const existingCat = await Category.findOne({ slug: category.id });
  if (!dry) {
    if (existingCat) {
      await Category.updateOne({ slug: category.id }, { $set: { name: category.name, subTitle: category.subTitle || "" } });
    } else {
      const last = await Category.findOne().sort({ order: -1 });
      await Category.create({ slug: category.id, name: category.name, subTitle: category.subTitle || "", order: (last?.order ?? -1) + 1 });
    }
  }
  let created = 0, updated = 0;
  for (const t of templates) {
    const doc = {
      name: t.name, tagline: t.tagline || "", category: category.id, feature: t.feature, options: t.options || {},
      cost_coins: t.cost_coins ?? 10, preview_url: (t.preview_url || "").replace(/^https?:\/\/[^/]+/i, ""),
      gender: t.gender || "all", min_people: t.min_people ?? 1, aspect_ratio: t.aspect_ratio || "9:16", order: t.order ?? 0,
    };
    const exists = await Template.exists({ slug: t.id });
    exists ? updated++ : created++;
    if (!dry) await Template.updateOne({ slug: t.id }, { $set: doc, $setOnInsert: { active: true } }, { upsert: true });
  }
  console.log(`${dry ? "[dry-run] " : ""}Category "${category.id}" ${existingCat ? "updated" : "created"}; templates: ${created} new, ${updated} updated (${templates.length} total)`);
} finally {
  await disconnectDB();
}

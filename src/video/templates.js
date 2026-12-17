import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Template from "../models/Template.js";
import Category from "../models/Category.js";
import { ApiError } from "../errors.js";
import { config } from "../config.js";
import { fetchMainCategories, fetchCategoryTemplates } from "./client.js";
import axios from "axios";
import { downloadVideo } from "./mytrendApi.js";
import { savePreview, previewUrlFor } from "../storage.js";
import { slugOf } from "./categories.js";

// Imports Mytrend video templates into the Admin Panel's templates, category by category.
// Mytrend only: no AILab credentials, endpoints or fallback are used here.
//  - only templates of MAIN categories are read (the category list comes from section=main)
//  - private / adult / 18+ templates are dropped by normalizeTemplates()
//  - existing templates (AILab or earlier imports) are never modified
//  - imported templates start INACTIVE unless the admin asks otherwise, so the app lists them only on purpose

const SLUG = /^[a-z0-9_]{2,40}$/;
const titleOf = (s) => String(s).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const RATIOS = [["9:16", 9 / 16], ["16:9", 16 / 9], ["1:1", 1], ["4:5", 4 / 5], ["3:4", 3 / 4], ["4:3", 4 / 3]];

/** Nearest common aspect ratio of a video, or null when the size is unknown. */
export function aspectRatioOf(width, height) {
  if (!width || !height) return null;
  const r = width / height;
  return RATIOS.reduce((best, cur) => (Math.abs(cur[1] - r) < Math.abs(best[1] - r) ? cur : best))[0];
}

const PREVIEW_MAX_BYTES = 40 * 1024 * 1024;
const COPY_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isHttp = (u) => /^http:\/\//i.test(u || "");
/** A plain-http link to the Mytrend host: blocked on https pages and in apps, so it is never kept once we can copy it. */
const isMytrendHttpLink = (u) => isHttp(u) && Boolean(config.video.origin) && u.startsWith(config.video.origin + "/");

/** Only Mytrend's own host is ever fetched (no link from the answer can send us elsewhere). */
function mytrendUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  return config.video.origin && u.origin === config.video.origin ? u : null;
}

/**
 * Reads the first bytes of a Mytrend preview to see that it exists and is a video (nothing is stored).
 * Returns { ok: true, bytes } (total size when known) or { ok: false, reason }.
 */
export async function probePreview(url) {
  if (!mytrendUrl(url)) return { ok: false, reason: "not a Mytrend link" };
  try {
    const r = await axios.get(url, { headers: { Range: "bytes=0-1023" }, responseType: "arraybuffer", timeout: 15 * 1000, maxRedirects: 0, maxContentLength: PREVIEW_MAX_BYTES, validateStatus: (st) => st === 200 || st === 206 });
    const buf = Buffer.from(r.data);
    if (buf.length < 12 || buf.toString("ascii", 4, 8) !== "ftyp") return { ok: false, reason: "not a valid video file" };
    const total = Number(/\/(\d+)$/.exec(String(r.headers["content-range"] || ""))?.[1]) || (r.status === 200 ? buf.length : 0);
    return { ok: true, bytes: total };
  } catch (e) {
    return { ok: false, reason: e.response ? `Mytrend answered HTTP ${e.response.status}` : "could not reach Mytrend" };
  }
}

/** Name of our copy. The size makes it exact and known before copying, so the admin sees the new URL up front. */
export const previewFileName = (slug, bytes) => `${slug}-${bytes}.mp4`;

/**
 * Copies one Mytrend preview video to our own storage (DigitalOcean Spaces, or /videos/previews/ without Spaces).
 * Retries a failed copy twice. Only the Mytrend host is fetched.
 * Returns { ok: true, url, bytes } or { ok: false, reason } (a short, key-free text).
 */
export async function copyPreview(url, slug) {
  if (!config.video.copyPreviews) return { ok: false, reason: "copying previews is switched off" };
  if (!url || !mytrendUrl(url)) return { ok: false, reason: "not a Mytrend link" };
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  let reason = "copy failed";
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt++) {
    const tmp = path.join(config.uploadsDir, `preview-${crypto.randomUUID()}.mp4`);
    try {
      let bytes;
      try {
        bytes = await downloadVideo(url, tmp, { maxBytes: PREVIEW_MAX_BYTES, timeout: 30 * 1000, maxRedirects: 0, minBytes: 256 });
      } catch (e) {
        reason = e.code === "DOWNLOAD_INVALID" ? "not a valid video file" : "download from Mytrend failed";
        throw e;
      }
      try {
        return { ok: true, url: (await savePreview(tmp, previewFileName(slug, bytes))).url, bytes };
      } catch (e) {
        reason = "upload to our storage failed";
        throw e;
      }
    } catch {
      if (attempt < COPY_ATTEMPTS) await sleep(config.video.retryMs * attempt);
    } finally {
      fs.rm(tmp, { force: true }, () => {});
    }
  }
  console.warn(`[video] could not copy the preview of ${slug}: ${reason}`);
  return { ok: false, reason };
}

/** Runs fn over items, 4 at a time. After 3 failures in a row it stops (Mytrend or storage is down): the rest stay undefined. */
async function runPool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  let streak = 0;
  const worker = async () => {
    while (next < items.length && streak < 3) {
      const i = next++;
      out[i] = await fn(items[i]);
      streak = out[i].ok ? 0 : streak + 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return out;
}

const sameList = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

/** Local slug of a remote template: same rule as the older import, so earlier imports are recognised. */
export const templateSlug = (categoryId, templateId) => slugOf(`${slugOf(categoryId)}_${templateId}`);

/**
 * Reads the templates of the main categories (all, or just `category`) and marks which exist locally.
 * Writes nothing. A category whose templates cannot be read is reported in `failed_categories`.
 */
export async function previewMainTemplates({ category } = {}) {
  const { categories: main } = await fetchMainCategories();
  if (category && !main.some((c) => c.id === category)) throw new ApiError(404, "Not a main Mytrend category", "NOT_MAIN_CATEGORY");
  const wanted = category ? main.filter((c) => c.id === category) : main;

  const localCats = new Set((await Category.find({}, { slug: 1 }).lean()).map((c) => c.slug));
  const local = await Template.find({}, { slug: 1, feature: 1, options: 1 }).lean();
  const slugs = new Set(local.map((t) => t.slug));
  const pairs = new Set(local.filter((t) => t.feature === "video_api" && t.options?.category && t.options?.template)
    .map((t) => `${t.options.category}/${t.options.template}`));

  const items = [];
  const excluded_private = [];
  const failed_categories = [];
  const seenSlugs = new Set();
  let firstError;
  for (const c of wanted) {
    let result;
    try { result = await fetchCategoryTemplates(c.id); } catch (e) {
      firstError ||= e;
      failed_categories.push({ category: c.id, error: e instanceof ApiError ? e.message : "Could not read this category" });
      continue;
    }
    excluded_private.push(...result.excluded);
    const catSlug = slugOf(c.id);
    for (const t of result.templates) {
      const slug = templateSlug(c.id, t.id);
      let status = "new";
      if (!t.valid_id || !SLUG.test(slug)) status = "invalid";
      else if (seenSlugs.has(slug)) status = "duplicate";
      else if (slugs.has(slug) || pairs.has(`${c.id}/${t.id}`)) status = "exists";
      else if (!localCats.has(catSlug)) status = "category_missing";
      seenSlugs.add(slug);
      items.push({
        id: t.id, category: c.id, slug, name: t.title || titleOf(t.id), faces: t.faces, slot_labels: t.slot_labels,
        preview_url: t.preview_url, duration_s: t.duration_s, width: t.width, height: t.height,
        aspect_ratio: aspectRatioOf(t.width, t.height), status,
      });
    }
  }
  if (wanted.length && failed_categories.length === wanted.length) throw firstError; // nothing could be read: a real failure
  return { items, excluded_private, failed_categories };
}

/**
 * Creates the templates that do not exist yet. Safe to repeat: each template is an atomic upsert on its slug.
 * @param category  only this remote category
 * @param ids       only these remote template ids
 * @param cost_coins coins per generation (default 20)
 * @param activate  create them active (default false)
 */
export async function importMainTemplates({ category, ids, cost_coins, activate = false } = {}) {
  const cost = cost_coins === undefined ? 20 : Number(cost_coins);
  if (!Number.isInteger(cost) || cost < 0) throw new ApiError(400, "cost_coins must be an integer >= 0");
  const { items, excluded_private, failed_categories } = await previewMainTemplates({ category });
  const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  const selected = wanted ? items.filter((i) => wanted.has(i.id)) : items;
  const copyOn = config.video.copyPreviews;

  const last = await Template.findOne({}, { order: 1 }).sort({ order: -1 }).lean();
  let order = last ? (last.order ?? 0) + 1 : 0;
  const created = [];
  const existing = [];
  const skipped = [];
  for (const item of selected) {
    if (item.status === "exists") { existing.push(item.id); continue; }
    if (item.status !== "new") { skipped.push({ id: item.id, reason: item.status }); continue; }
    // A plain-http Mytrend preview is never stored while copying is on: the template starts without one and gets our https copy below.
    const needsCopy = copyOn && isHttp(item.preview_url);
    const doc = {
      slug: item.slug,
      name: item.name,
      tagline: item.faces === 2 ? `2 photos: ${(item.slot_labels.length ? item.slot_labels : ["Person 1", "Person 2"]).join(" + ")}` : "",
      category: slugOf(item.category),
      feature: "video_api",
      options: { category: item.category, template: item.id },
      cost_coins: cost,
      preview_url: needsCopy ? "" : item.preview_url,
      min_people: item.faces,
      ...(item.aspect_ratio ? { aspect_ratio: item.aspect_ratio } : {}),
      ...(item.duration_s ? { duration_s: item.duration_s } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      slot_labels: item.slot_labels,
      order,
      active: activate === true,
    };
    const r = await Template.updateOne({ slug: item.slug }, { $setOnInsert: doc }, { upsert: true });
    if (r.upsertedCount) { created.push({ id: item.id, slug: item.slug, name: item.name, category: doc.category, active: doc.active, remote_preview: needsCopy ? item.preview_url : "" }); order++; }
    else existing.push(item.id); // created by someone else a moment ago
  }
  // Mytrend previews are plain http (blocked on https pages and in apps): keep our own https copy of each new one.
  let previews_copied = 0;
  const preview_failures = [];
  const toCopy = created.filter((c) => c.remote_preview);
  const results = await runPool(toCopy, (c) => copyPreview(c.remote_preview, c.slug));
  for (const [i, c] of toCopy.entries()) {
    const res = results[i];
    if (res?.ok) {
      // only while the preview is still empty (never over something the admin set meanwhile)
      const w = await Template.updateOne({ slug: c.slug, preview_url: "" }, { $set: { preview_url: res.url, preview_copy: res.url } });
      if (w.modifiedCount) previews_copied++;
    } else preview_failures.push({ slug: c.slug, reason: res?.reason || "skipped after repeated failures" });
  }
  const not_found = wanted ? [...wanted].filter((id) => !items.some((i) => i.id === id)) : [];
  console.log(`[video] template import: fetched ${items.length}, created ${created.length}, existing ${existing.length}, skipped ${skipped.length}, excluded private ${excluded_private.length}, failed categories ${failed_categories.length}, previews copied ${previews_copied}, previews not copied ${preview_failures.length}`);
  return {
    fetched: items.length, created: created.map(({ remote_preview, ...c }) => c), existing, skipped, excluded_private, failed_categories, not_found, // eslint-disable-line no-unused-vars
    previews_copied, previews_failed: preview_failures.length, preview_failures,
  };
}

/**
 * Compares the imported Mytrend templates with Mytrend now. Only Mytrend-owned fields are ever changed
 * (preview, photo count, size, duration, slot labels, aspect ratio, the auto-made "2 photos" tagline): never
 * name, price, order or active. A preview that already works (https, or one the admin uploaded) is never replaced:
 * only an empty preview or a plain-http Mytrend link is. Templates Mytrend no longer lists are reported, never
 * deleted, and only deactivated when asked.
 *
 * Default is a dry run: nothing is written, but the answer lists every preview that needs attention with its
 * old URL, the new URL and a status (`previews`), so it can be reviewed before apply.
 */
export async function syncMainTemplates({ apply = false, deactivate_missing = false } = {}) {
  const { items, failed_categories } = await previewMainTemplates();
  const remote = new Map(items.map((i) => [`${i.category}/${i.id}`, i]));
  const unreadable = new Set(failed_categories.map((f) => f.category)); // never call these "removed"
  const copyOn = config.video.copyPreviews;
  const local = await Template.find({ feature: "video_api", "options.template": { $exists: true, $ne: "" } }).lean();

  const updated = [];
  const removed = [];
  const deactivated = [];
  const previews = []; // { slug, name, old_url, new_url, status, detail }
  const plans = [];
  const jobs = [];
  let unchanged = 0;
  let previews_kept = 0;
  const row = (t, extra) => ({ slug: t.slug, name: t.name, old_url: t.preview_url || "", new_url: "", status: "", detail: "", ...extra });

  for (const t of local) {
    const r = remote.get(`${t.options.category}/${t.options.template}`);
    // Ours to change only when empty or a plain-http Mytrend link. Working https previews and admin uploads stay.
    const own = !t.preview_url || isMytrendHttpLink(t.preview_url);
    if (!r) {
      if (unreadable.has(t.options.category)) continue;
      removed.push({ slug: t.slug, id: t.options.template, active: t.active !== false });
      if (deactivate_missing && t.active !== false) {
        if (apply) await Template.updateOne({ slug: t.slug }, { $set: { active: false } });
        deactivated.push(t.slug);
      }
      if (own) previews.push(row(t, { status: "not_on_mytrend", detail: "Mytrend no longer lists this template, so its preview cannot be repaired (nothing is changed or deleted)" }));
      continue;
    }
    const want = {};
    if (!own) previews_kept++;
    else if (!r.preview_url) previews.push(row(t, { status: "no_preview_at_mytrend", detail: "Mytrend has no preview for this template" }));
    else if (copyOn) jobs.push({ t, r, want });
    else if (r.preview_url !== t.preview_url) {
      want.preview_url = r.preview_url;
      previews.push(row(t, { status: apply ? "linked" : "will_link", new_url: r.preview_url, detail: "copying previews is switched off: the Mytrend http link is stored" }));
    }
    if (r.faces !== t.min_people) want.min_people = r.faces;
    if (r.aspect_ratio && r.aspect_ratio !== t.aspect_ratio) want.aspect_ratio = r.aspect_ratio;
    if (r.duration_s && r.duration_s !== t.duration_s) want.duration_s = r.duration_s;
    if (r.width && r.width !== t.width) want.width = r.width;
    if (r.height && r.height !== t.height) want.height = r.height;
    if (!sameList(r.slot_labels, t.slot_labels)) want.slot_labels = r.slot_labels;
    const autoTagline = !t.tagline || t.tagline.startsWith("2 photos:");
    const tagline = r.faces === 2 ? `2 photos: ${(r.slot_labels.length ? r.slot_labels : ["Person 1", "Person 2"]).join(" + ")}` : "";
    if (autoTagline && tagline !== (t.tagline || "")) want.tagline = tagline;
    plans.push({ t, want });
  }

  // Previews: a dry run only checks that Mytrend still serves each one; apply copies it to our storage.
  const results = await runPool(jobs, (j) => (apply ? copyPreview(j.r.preview_url, j.t.slug) : probePreview(j.r.preview_url)));
  for (const [i, j] of jobs.entries()) {
    const res = results[i];
    if (!res) { previews.push(row(j.t, { status: "not_attempted", detail: "skipped after repeated failures; run it again" })); continue; }
    if (!res.ok) { previews.push(row(j.t, { status: apply ? "failed" : "unreachable", detail: `${res.reason}; the current value is kept` })); continue; }
    if (apply) {
      j.want.preview_url = res.url;
      j.want.preview_copy = res.url;
      previews.push(row(j.t, { status: "copied", new_url: res.url, detail: "copied to our storage" }));
    } else {
      const planned = previewUrlFor(res.bytes ? previewFileName(j.t.slug, res.bytes) : `${j.t.slug}-<size>.mp4`);
      j.want.preview_url = planned; // (a dry run writes nothing: this only lists the field as "would change")
      previews.push(row(j.t, { status: "will_copy", new_url: planned, detail: "will be copied to our storage" }));
    }
  }

  for (const { t, want } of plans) {
    const fields = Object.keys(want).filter((k) => k !== "preview_copy");
    if (!fields.length) { unchanged++; continue; }
    if (apply) await Template.updateOne({ slug: t.slug }, { $set: want });
    updated.push({ slug: t.slug, fields });
  }
  const count = (...st) => previews.filter((p) => st.includes(p.status)).length;
  const previews_copied = count("copied");
  const previews_failed = count("failed", "not_attempted");
  const previews_summary = Object.fromEntries([...new Set(previews.map((p) => p.status))].map((s) => [s, count(s)]));
  const new_available = items.filter((i) => i.status === "new").length;
  console.log(`[video] template sync (${apply ? "applied" : "dry run"}): updated ${updated.length}, removed upstream ${removed.length}, deactivated ${deactivated.length}, unchanged ${unchanged}, new available ${new_available}, previews copied ${previews_copied}, not copied ${previews_failed}, working previews kept ${previews_kept}`);
  return { applied: Boolean(apply), updated, removed, deactivated, unchanged, new_available, failed_categories, previews, previews_summary, previews_copied, previews_failed, previews_kept };
}

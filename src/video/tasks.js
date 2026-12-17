import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { tokensEnabled } from "../db.js";
import * as usage from "../usage.js";
import { saveVideo } from "../storage.js";
import VideoTask from "../models/VideoTask.js";
import { inspectImage, photoProblem } from "./image.js";
import { endUserId, startGeneration, fetchStatus, downloadVideo } from "./mytrendApi.js";

// Mytrend video generation as a background task.
//   submit()   consent + photo checks -> idempotency -> active limit -> charge coins -> start on Mytrend -> 202
//   monitor()  poll Mytrend -> download the finished video -> keep it for good -> completed
//   failTask() the only place a task fails; refunds the coins exactly once
// Mytrend credentials only. Nothing here calls AILab.

export const MAX_ACTIVE_PER_DEVICE = 2; // Mytrend allows 2 active tasks per end user
const MAX_POLL_ERRORS = 8; // consecutive transient poll failures before giving up
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = new Map(); // task_id -> promise of its monitor

// ---------------- consent ----------------

const isTrue = (v) => v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");

/** Both confirmations are required for every person. Anything but an explicit "true" is a refusal. */
export function parseConsent(body = {}, faces = 1) {
  const consent = {};
  const people = faces === 2 ? [["", "first person"], ["_2", "second person"]] : [["", "the person in the photo"]];
  for (const [suffix, who] of people) {
    if (!isTrue(body[`age_confirmed${suffix}`])) throw new ApiError(422, `Confirm that ${who} is 18 or older (age_confirmed${suffix}=true)`, "AGE_NOT_CONFIRMED");
    if (!isTrue(body[`rights_confirmed${suffix}`])) throw new ApiError(422, `Confirm that ${who} agrees to this video (rights_confirmed${suffix}=true)`, "CONSENT_NOT_CONFIRMED");
    consent[`age_confirmed${suffix}`] = true;
    consent[`rights_confirmed${suffix}`] = true;
  }
  return { ...consent, confirmed_at: new Date().toISOString() };
}

// ---------------- failing, refunding ----------------

/** Puts the coins back and records it. Called only by the one caller that won the claim in failTask / reconcile. */
async function applyRefund(t) {
  await usage.refundTokens(t.device_id, t.cost);
  await VideoTask.updateOne({ task_id: t.task_id }, { $set: { refund_done: true } });
}

/** Older / interrupted case: a failed, charged task whose refund was never claimed. Claims it atomically, then refunds. */
async function refundOnce(taskId) {
  const claimed = await VideoTask.findOneAndUpdate(
    { task_id: taskId, charged: true, refunded: false, status: "failed" }, { $set: { refunded: true } }, { returnDocument: "after", lean: true });
  if (!claimed) return false;
  await applyRefund(claimed);
  return true;
}

/**
 * Fails an active task and claims its refund in ONE atomic update (so exactly one caller can ever refund it),
 * then puts the coins back. Returns false when the task was already finished (nothing changes).
 */
export async function failTask(taskId, { code, category, message, canRetry = true }) {
  const lit = (v) => ({ $literal: v });
  const t = await VideoTask.findOneAndUpdate(
    { task_id: taskId, status: { $in: ["queued", "processing"] } },
    [{ $set: {
      status: lit("failed"), stage: lit(""), error_code: lit(code), error_category: lit(category), error_message: lit(String(message || "").slice(0, 300)),
      can_retry: lit(canRetry), completed_at: "$$NOW", refunded: "$charged",
    } }],
    { returnDocument: "after", lean: true, updatePipeline: true });
  if (!t) return false;
  console.warn(`[video] task ${taskId} failed (${category}/${code})`);
  if (t.charged) await applyRefund(t).catch((e) => console.error("[video] refund failed, reconcile will complete it:", e.message));
  return true;
}

// ---------------- submit ----------------

const balanceOf = async (deviceId) => (await usage.registerDevice(deviceId)).tokens;

/**
 * @param template  catalog template (feature video_api, options.category / options.template, min_people 1 or 2)
 * @param files     multer files { image: [f], image_2: [f] }
 * @returns { task, created, tokens }
 */
export async function submit({ template, deviceId, meta, body, files, ip }) {
  if (!tokensEnabled()) throw new ApiError(503, "Video generation needs the database", "TOKENS_DISABLED");
  if (!config.video.baseUrl || !config.video.apiKey) throw new ApiError(503, "Video generation is not available right now", "VIDEO_NOT_CONFIGURED"); // before any charge
  const faces = template.min_people === 2 ? 2 : 1;
  const consent = parseConsent(body, faces); // 1. consent first: nothing else happens without it

  // 2. photos: JPEG / PNG, 256-4096 px, two different photos for two people
  const picked = [files?.image?.[0], faces === 2 ? files?.image_2?.[0] : null].filter(Boolean);
  if (!picked[0]) throw new ApiError(400, 'Image is required (multipart field "image")', "IMAGE_REQUIRED");
  if (faces === 2 && !picked[1]) throw new ApiError(400, 'This template needs two photos: "image" and "image_2"', "IMAGE_REQUIRED");
  const infos = picked.map((f) => inspectImage(f.path));
  infos.forEach((info, i) => {
    const problem = photoProblem(info, faces === 2 ? `Photo ${i + 1}` : "Photo");
    if (problem) throw new ApiError(info.type ? 422 : 415, problem, info.type ? "PHOTO_INVALID" : "UNSUPPORTED_IMAGE");
  });
  if (faces === 2 && infos[0].sha256 === infos[1].sha256) throw new ApiError(422, "The two photos must be different", "SAME_PHOTO");

  const requestId = typeof body?.request_id === "string" && REQUEST_ID.test(body.request_id.trim()) ? body.request_id.trim() : undefined;
  if (body?.request_id !== undefined && !requestId) throw new ApiError(400, "request_id must be 8-64 characters: letters, digits, _ or -", "VALIDATION_ERROR");

  await usage.registerDevice(deviceId, meta, ip);

  // 3. the same request twice never charges twice
  if (requestId) {
    const again = await VideoTask.findOne({ device_id: deviceId, request_id: requestId }).lean();
    if (again) return { task: again, created: false, tokens: await balanceOf(deviceId) };
  }
  // 4. at most 2 running videos per device (Mytrend's own limit)
  if ((await VideoTask.countDocuments({ device_id: deviceId, status: { $in: ["queued", "processing"] } })) >= MAX_ACTIVE_PER_DEVICE) {
    throw Object.assign(new ApiError(429, "You already have 2 videos in progress. Wait for one to finish.", "TOO_MANY_JOBS"), { tokens: await balanceOf(deviceId) });
  }

  // 5. charge (atomic), then record the task. From here every failure refunds through failTask().
  const cost = template.cost_coins;
  let tokens;
  if (cost > 0) {
    tokens = await usage.spendTokens(deviceId, cost);
    if (tokens === null) {
      throw Object.assign(new ApiError(402, "Not enough tokens. Please buy more tokens to continue.", "INSUFFICIENT_TOKENS"), { tokens: await balanceOf(deviceId), required: cost });
    }
  } else tokens = await balanceOf(deviceId);

  let task;
  try {
    task = (await VideoTask.create({
      task_id: crypto.randomUUID(), device_id: deviceId, request_id: requestId, template: template.id,
      remote_category: template.options?.category, remote_template: template.options?.template, faces, cost, charged: cost > 0, consent,
    })).toObject();
  } catch (e) {
    if (cost > 0) await usage.refundTokens(deviceId, cost); // nothing was recorded: give the coins back
    if (e.code === 11000 && requestId) { // a parallel request with the same request_id won
      return { task: await VideoTask.findOne({ device_id: deviceId, request_id: requestId }).lean(), created: false, tokens: await balanceOf(deviceId) };
    }
    throw e;
  }

  // 6. start on Mytrend (template_id when known, otherwise its category: Mytrend picks a template that fits)
  let started;
  try {
    started = await startGeneration({
      endUser: endUserId(deviceId), templateId: template.options?.template, category: template.options?.category,
      photos: picked.map((f) => ({ path: f.path, filename: f.originalname, mimetype: infos[picked.indexOf(f)].type === "png" ? "image/png" : "image/jpeg" })),
      consent,
    });
  } catch (e) {
    await VideoTask.updateOne({ task_id: task.task_id }, { $set: { attempts: e.attempts || 1 } });
    await failTask(task.task_id, { code: e.code || "START_FAILED", category: e.status === 422 ? "photo" : "service", message: e.message, canRetry: e.status !== 404 });
    throw Object.assign(e, { tokens: await balanceOf(deviceId) });
  }

  // Mytrend answered an identical running request with the task of an earlier submit: that one is still ours -> no second charge
  if (!started.created) {
    const other = await VideoTask.findOne({ upstream_task_id: started.taskId, device_id: deviceId, status: { $in: ["queued", "processing"] }, task_id: { $ne: task.task_id } }).lean();
    if (other) {
      await failTask(task.task_id, { code: "DUPLICATE_SUBMISSION", category: "server", message: "The same video is already being generated", canRetry: false });
      return { task: other, created: false, tokens: await balanceOf(deviceId) };
    }
  }

  task = await VideoTask.findOneAndUpdate({ task_id: task.task_id }, { $set: { upstream_task_id: started.taskId, status: "processing", attempts: started.attempts, message: "Queued" } }, { returnDocument: "after", lean: true });
  monitor(task.task_id); // background
  return { task, created: true, tokens };
}

// ---------------- background monitor ----------------

/** Runs (at most once per task) in the background. Never throws. Returns the promise so tests and `wait` can await it. */
export function monitor(taskId) {
  if (running.has(taskId)) return running.get(taskId);
  const p = poll(taskId)
    .catch(async (e) => {
      console.error(`[video] monitor ${taskId} crashed:`, e.message);
      await failTask(taskId, { code: "SERVER_ERROR", category: "server", message: "Video generation failed", canRetry: true }).catch(() => {});
    })
    .finally(() => running.delete(taskId));
  running.set(taskId, p);
  return p;
}
export const waitFor = (taskId) => running.get(taskId) || Promise.resolve();

async function poll(taskId) {
  let task = await VideoTask.findOne({ task_id: taskId }).lean();
  if (!task || !["queued", "processing"].includes(task.status) || !task.upstream_task_id) return;
  const endUser = endUserId(task.device_id);
  const deadline = new Date(task.createdAt).getTime() + config.video.maxWaitMs;
  let errors = 0;
  let last = { progress: task.progress, message: task.message };

  while (Date.now() < deadline) {
    await sleep(config.video.pollMs);
    let st;
    try {
      st = await fetchStatus(task.upstream_task_id, endUser);
      errors = 0;
    } catch (e) {
      if (e.transient && ++errors < MAX_POLL_ERRORS) continue;
      return void (await failTask(taskId, { code: e.code || "SERVICE_UNAVAILABLE", category: "service", message: "The video service is unavailable", canRetry: true }));
    }
    if (st.status === "failed") {
      const photo = st.error_category === "photo";
      return void (await failTask(taskId, { code: photo ? "PHOTO_REJECTED" : "GENERATION_FAILED", category: photo ? "photo" : "service",
        message: st.message || (photo ? "The photo could not be used. Please try another photo." : "Video generation failed. Please try again later."), canRetry: st.can_retry }));
    }
    if (st.status === "completed") return void (await finish(task, st));
    const progress = st.progress ?? last.progress;
    if (progress !== last.progress || st.message !== last.message) {
      last = { progress, message: st.message };
      await VideoTask.updateOne({ task_id: taskId, status: { $in: ["queued", "processing"] } }, { $set: { status: st.status, progress, message: st.message } });
    }
  }
  await failTask(taskId, { code: "TIMEOUT", category: "timeout", message: "Video generation took too long. Please try again.", canRetry: true });
}

/** The video is ready on Mytrend: download it, keep our own copy, and only then mark the task completed. */
async function finish(task, st) {
  await VideoTask.updateOne({ task_id: task.task_id, status: { $in: ["queued", "processing"] } }, { $set: { stage: "storing", progress: 99, message: "Saving your video" } });
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const tmp = path.join(config.uploadsDir, `video-${task.task_id}.tmp`);
  const name = `${crypto.randomBytes(16).toString("hex")}.mp4`; // unguessable
  let url = st.video_url;
  let lastError;
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) { // the link is short-lived: ask for a fresh one
          await sleep(config.video.retryMs * attempt);
          url = (await fetchStatus(task.upstream_task_id, endUserId(task.device_id))).video_url || url;
        }
        await downloadVideo(url, tmp);
        const saved = await saveVideo(tmp, name);
        const done = await VideoTask.findOneAndUpdate(
          { task_id: task.task_id, status: { $in: ["queued", "processing"] } },
          { $set: { status: "completed", stage: "", progress: 100, message: "Your video is ready", video_key: saved.key, video_url: saved.url, video_bytes: saved.bytes, completed_at: new Date() } });
        if (!done) console.warn(`[video] task ${task.task_id} finished after it had already failed: copy kept but not delivered`);
        else console.log(`[video] task ${task.task_id} completed (${saved.bytes} bytes)`);
        return;
      } catch (e) {
        lastError = e;
        console.warn(`[video] task ${task.task_id} storing attempt ${attempt} failed: ${e.code || e.message}`);
      }
    }
  } finally {
    fs.rm(tmp, { force: true }, () => {});
  }
  await failTask(task.task_id, { code: lastError?.code || "STORAGE_FAILED", category: "storage", message: "The video was made but could not be saved. Please try again.", canRetry: true });
}

// ---------------- app-facing shape ----------------

/** Absolute URL of our copy: Spaces URLs are absolute already, local copies get this server's (or the CDN's) base. */
export const videoUrlOf = (task, base) => (!task.video_url ? undefined : /^https?:\/\//i.test(task.video_url) ? task.video_url : `${base}${task.video_url}`);

export function taskOut(task, base) {
  const out = {
    success: true, task_id: task.task_id, status: task.status, progress: task.status === "completed" ? 100 : task.progress || 0,
    message: task.message || "", template: task.template, created_at: task.createdAt,
  };
  if (task.status === "completed") out.video = videoUrlOf(task, base);
  if (task.status === "failed") {
    out.error = { code: task.error_code || "GENERATION_FAILED", category: task.error_category || "service", message: task.error_message || "Video generation failed", can_retry: task.can_retry !== false };
    out.refunded = Boolean(task.refund_done); // true only when the coins are back on the device
  }
  return out;
}

// ---------------- startup / admin reconciliation ----------------

/**
 * After a restart: running tasks continue (Mytrend keeps working), tasks that never reached Mytrend are failed and refunded,
 * and refunds that were claimed but not finished are completed. Returns counts. Never refunds a task twice.
 */
export async function reconcileTasks() {
  const out = { resumed: 0, failed: 0, refunds_completed: 0 };
  for (const t of await VideoTask.find({ status: { $in: ["queued", "processing"] } }).lean()) {
    if (running.has(t.task_id)) continue;
    if (t.upstream_task_id) { monitor(t.task_id); out.resumed++; }
    else if (await failTask(t.task_id, { code: "SERVER_RESTARTED", category: "server", message: "The server restarted before the video started. Please try again.", canRetry: true })) out.failed++;
  }
  const cutoff = new Date(Date.now() - 60 * 1000);
  for (const t of await VideoTask.find({ status: "failed", charged: true, refunded: true, refund_done: false, updatedAt: { $lt: cutoff } }, { task_id: 1, device_id: 1, cost: 1 }).lean()) {
    // claimed but never finished (crash between the claim and the coins): finish it once
    const mark = await VideoTask.updateOne({ task_id: t.task_id, refund_done: false }, { $set: { refund_done: true } });
    if (mark.modifiedCount) { await usage.refundTokens(t.device_id, t.cost); out.refunds_completed++; }
  }
  for (const t of await VideoTask.find({ status: "failed", charged: true, refunded: false }, { task_id: 1 }).lean()) {
    if (await refundOnce(t.task_id)) out.refunds_completed++;
  }
  console.log(`[video] reconcile: resumed ${out.resumed}, failed ${out.failed}, refunds completed ${out.refunds_completed}`);
  return out;
}

/** Photos are only needed until Mytrend has them: remove temporary upload files that were left behind (e.g. by a crash). */
export function cleanupStaleUploads(maxAgeMs = 60 * 60 * 1000) {
  try {
    for (const f of fs.readdirSync(config.uploadsDir)) {
      const p = path.join(config.uploadsDir, f);
      const st = fs.statSync(p);
      if (st.isFile() && Date.now() - st.mtimeMs > maxAgeMs) fs.rmSync(p, { force: true });
    }
  } catch { /* directory not created yet */ }
}

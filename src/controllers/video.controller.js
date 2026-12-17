import { config } from "../config.js";
import { ApiError } from "../errors.js";
import * as usage from "../usage.js";
import { removeUploads } from "../middlewares/upload.js";
import { baseUrlFor } from "../results.js";
import VideoTask from "../models/VideoTask.js";
import { submit, taskOut, waitFor, MAX_ACTIVE_PER_DEVICE } from "../video/tasks.js";

// App-facing Mytrend video endpoints (the app never talks to Mytrend and never sees its key or links):
//   POST /api/video/templates/{id}/generate   -> 202 { task_id, status, ... }   (or 200 with the video when wait=true)
//   GET  /api/video/tasks/{task_id}?device_id= -> status / progress / video / error
//   GET  /api/video/tasks?device_id=           -> this device's latest tasks

const fail = (res, e) => {
  const status = e.status || 500;
  if (status === 500) console.error("[video] error:", e);
  res.status(status).json({
    success: false,
    error: status === 500 ? "Internal server error" : e.message,
    ...(e.code ? { code: e.code } : {}),
    ...(e.tokens !== undefined ? { tokens: e.tokens } : {}),
    ...(e.required !== undefined ? { required: e.required } : {}),
  });
};

function deviceOf(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw new ApiError(400, "device_id is required", "DEVICE_ID_REQUIRED");
  const id = usage.normalizeDeviceId(raw);
  if (!id) throw new ApiError(400, "device_id is invalid", "DEVICE_ID_INVALID");
  return id;
}

/** Routes the "video_api" feature here; every other feature (AILab) continues through its own, unchanged chain. */
export const videoApiGenerate = (req, res, next) =>
  (req.feature?.id === "video_api" && !config.mockAi ? generateVideo(req, res) : next());

export async function generateVideo(req, res) {
  try {
    const deviceId = deviceOf(req.body?.device_id);
    const base = baseUrlFor(req);
    let result;
    try {
      result = await submit({ template: req.template, deviceId, meta: usage.deviceMetadata(req.body), body: req.body || {}, files: req.files, ip: req.ip });
    } finally {
      removeUploads(req); // the photos were only needed to start the video
    }
    const { task, created, tokens } = result;
    const wait = /^(1|true|yes)$/i.test(String(req.body?.wait ?? ""));
    if (wait && created) { // older clients: hold the request until the video is ready
      await waitFor(task.task_id);
      const done = await VideoTask.findOne({ task_id: task.task_id }).lean();
      if (done.status === "completed") return void res.json({ ...taskOut(done, base), tokens: (await usage.registerDevice(deviceId)).tokens });
      const e = new ApiError(done.error_category === "photo" ? 422 : done.error_category === "timeout" ? 504 : 502, done.error_message || "Video generation failed", done.error_code);
      e.tokens = (await usage.registerDevice(deviceId)).tokens;
      throw e;
    }
    return void res.status(created ? 202 : 200).json({
      ...taskOut(task, base), created, cost: task.cost, tokens,
      poll_url: `/api/video/tasks/${task.task_id}?device_id=${encodeURIComponent(deviceId)}`,
    });
  } catch (e) {
    return fail(res, e);
  }
}

export async function taskStatus(req, res) {
  try {
    const deviceId = deviceOf(req.query.device_id);
    if (!/^[0-9a-f-]{36}$/i.test(req.params.task_id)) throw new ApiError(404, "Task not found", "TASK_NOT_FOUND");
    const task = await VideoTask.findOne({ task_id: req.params.task_id, device_id: deviceId }).lean(); // a task is visible only to its own device
    if (!task) throw new ApiError(404, "Task not found", "TASK_NOT_FOUND");
    res.json(taskOut(task, baseUrlFor(req)));
  } catch (e) {
    fail(res, e);
  }
}

export async function listTasks(req, res) {
  try {
    const deviceId = deviceOf(req.query.device_id);
    const tasks = await VideoTask.find({ device_id: deviceId }).sort({ createdAt: -1 }).limit(20).lean();
    const base = baseUrlFor(req);
    res.json({ success: true, max_active: MAX_ACTIVE_PER_DEVICE, data: tasks.map((t) => taskOut(t, base)) });
  } catch (e) {
    fail(res, e);
  }
}

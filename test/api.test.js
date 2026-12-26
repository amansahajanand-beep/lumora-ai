import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";

// PNG signature + padding: passes the magic-byte check.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

let fake, fakeUrl, mongod, app;
const received = []; // what the fake AILab got: { path, apiKey, fields, files }
let failNext = false;
const videoCalls = [];
const mytrendCalls = []; // connection-test requests seen by the fake Mytrend API
let mytrendMode = "ok";
const mytrendTplCalls = []; // template-list requests seen by the fake Mytrend API
let previewMode = "off"; // fake Mytrend preview videos: "off" (old JSON answer), "mp4", "fail"
const previewCalls = [];
let mytrendTplMode = "legacy"; // "legacy" = the old single-category fake used by older tests
// fake Mytrend /v1/generate (Steps 4-7)
const genCalls = []; // POST /v1/generate
const pollCalls = []; // GET /v1/generate/{id}
const upTasks = new Map(); // upstream id -> { polls, mode }
const mediaHits = new Map();
let genMode = "ok", pollMode = "ok", dlMode = "ok", genOnce = 0, upSeq = 0;
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmp42"), Buffer.alloc(3000, 1)]);
let seq = 0;
const dev = (p = "dev") => `${p}-${++seq}`; // a fresh device (25 welcome tokens) per request

// ---- minimal multipart parser for the fake AILab ----
function parseMultipart(buf, contentType) {
  const boundary = "--" + /boundary=(.+)$/.exec(contentType)[1];
  const fields = {};
  const files = [];
  for (const part of buf.toString("latin1").split(boundary).slice(1, -1)) {
    const [head, ...rest] = part.split("\r\n\r\n");
    const name = /name="([^"]+)"/.exec(head)[1];
    if (/filename=/.test(head)) files.push(name);
    else fields[name] = rest.join("\r\n\r\n").replace(/\r\n$/, "");
  }
  return { fields, files };
}

before(async () => {
  fake = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/api/common/query-async-task-result")) {
        return res.end(JSON.stringify({ error_code: 0, task_status: 2, data: { image: "https://cdn.ailab/result.png" } }));
      }
      // ---- fake Mytrend: POST /v1/generate, GET /v1/generate/{id}, GET /media/{id}.mp4 ----
      const send = (status, body, headers = {}) => { res.statusCode = status; for (const [k, v] of Object.entries(headers)) res.setHeader(k, v); return res.end(JSON.stringify(body)); };
      if (req.method === "POST" && req.url === "/v1/generate") {
        const { fields, files } = parseMultipart(Buffer.concat(chunks), req.headers["content-type"]);
        genCalls.push({ fields, files, key: req.headers["x-api-key"], endUser: req.headers["x-mytrend-end-user"], ailab: req.headers["ailabapi-api-key"] });
        if (genMode === "start401") return send(401, { error: { code: "UNAUTHENTICATED", message: "bad key mtk_test_secret" } });
        if (genMode === "start422") return send(422, { error: { code: "PHOTO_TOO_SMALL", message: "photo rejected" } });
        if (genMode === "start429") return send(429, { error: { code: "TOO_MANY_JOBS", message: "slow down" } }, { "retry-after": "5" });
        if (genMode === "start503" || (genMode === "start503_once" && genOnce-- > 0)) return send(503, { error: { message: "down" } });
        if (genMode === "dedupe") {
          const key = `${req.headers["x-mytrend-end-user"]}|${fields.template_id}`;
          const known = [...upTasks.entries()].find(([, t]) => t.key === key);
          if (known) return send(200, { task_id: known[0], status: "processing", created: false });
          const id = `up-${++upSeq}`; upTasks.set(id, { polls: 0, mode: pollMode, key });
          return send(202, { task_id: id, status: "queued", created: true });
        }
        const id = `up-${++upSeq}`; upTasks.set(id, { polls: 0, mode: pollMode });
        return send(202, { task_id: id, status: "queued", created: true });
      }
      const pollMatch = req.method === "GET" && /^\/v1\/generate\/([\w-]+)$/.exec(req.url);
      if (pollMatch) {
        const id = pollMatch[1];
        pollCalls.push({ id, key: req.headers["x-api-key"], endUser: req.headers["x-mytrend-end-user"], ailab: req.headers["ailabapi-api-key"] });
        const t = upTasks.get(id);
        if (!t) return send(404, { error: { code: "NOT_FOUND", message: "no task" } });
        t.polls++;
        if (t.mode === "photo_fail") return send(200, { task_id: id, status: "failed", message: "No usable face found", error_category: "photo", can_retry: true });
        if (t.mode === "service_fail") return send(200, { task_id: id, status: "failed", message: "Renderer crashed", error_category: "service", can_retry: true });
        if (t.mode === "stuck") return send(200, { task_id: id, status: "processing", progress: 10, message: "Rendering" });
        if (t.mode === "lost") return send(404, { error: { code: "NOT_FOUND" } });
        if (t.mode === "transient" && t.polls <= 2) return send(503, { error: { message: "blip" } });
        if (t.polls < 2) return send(200, { task_id: id, status: "processing", progress: 40, message: "Rendering" });
        return send(200, { task_id: id, status: "completed", progress: 100, video_url: `${fakeUrl}/media/${id}.mp4`, video_url_expires_at: "2099-01-01T00:00:00Z" });
      }
      const mediaMatch = req.method === "GET" && /^\/media\/([\w-]+)\.mp4$/.exec(req.url);
      if (mediaMatch) {
        const hits = (mediaHits.get(mediaMatch[1]) || 0) + 1; mediaHits.set(mediaMatch[1], hits);
        if (dlMode === "fail" || (dlMode === "fail_first" && hits === 1)) { res.statusCode = 500; return res.end("nope"); }
        res.setHeader("content-type", "video/mp4");
        return res.end(dlMode === "bad" ? Buffer.alloc(3000, 0x41) : MP4);
      }
      if (req.method === "GET" && req.url.startsWith("/v1/categories?section=main")) { // Mytrend connection test
        mytrendCalls.push({ url: req.url, key: req.headers["x-api-key"] });
        if (mytrendMode === "401") { res.statusCode = 401; return res.end(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "mtk_test_secret rejected" } })); }
        if (mytrendMode === "empty") return res.end(JSON.stringify({ categories: [] }));
        if (mytrendMode === "dance") return res.end(JSON.stringify({ categories: [{ id: "dance", count: 2 }] })); // the old single-category fake
        if (mytrendMode === "malformed") return res.end(JSON.stringify({ unexpected: true }));
        // a key with a WIDE scope that still gets junk and 18+ entries in its main list (worst case): helloween is a normal main category
        if (mytrendMode === "wide") return res.end(JSON.stringify({ categories: ["dance", "festival", "general", "helloween", "sports", "uncategorized", "romance_kissing"].map((id) => ({ id, count: 1 })) }));
        if (mytrendMode === "extra") return res.end(JSON.stringify({ categories: [{ id: "dance", count: 5 }, { id: "new_season", name: "New Season", count: 3 }, { id: "Spring Fun", count: 1 }, { id: "spring_fun", count: 1 }, { id: "adult_only", count: 1 }, { id: "flagged_cat", private: true, count: 1 }, { id: "section_cat", section: "private", count: 1 }, { id: "age_cat", min_age: 18, count: 1 }, { id: "romance_kissing", count: 1 }, { id: "x", count: 1 }] }));
        const ids = ["action", "adventure", "birthday", "dance", "festival", "general", "helloween", "sports", "trending", ...(mytrendMode === "private" ? ["romance_kissing"] : [])];
        return res.end(JSON.stringify({ categories: (mytrendMode === "partial" ? ids.slice(0, 3) : ids).map((id) => ({ id, count: 1 })) }));
      }
      const prevMatch = req.method === "GET" && /^\/v1\/templates\/([A-Za-z0-9_.-]+)\/preview$/.exec(req.url);
      if (prevMatch && previewMode !== "off") { // Mytrend preview video (plain http, no key needed)
        previewCalls.push({ id: prevMatch[1], key: req.headers["x-api-key"] });
        if (previewMode === "fail") { res.statusCode = 500; return res.end("boom"); }
        res.setHeader("content-type", "video/mp4");
        return res.end(MP4);
      }
      const tplMatch = req.method === "GET" && /^\/v1\/categories\/([A-Za-z0-9_-]+)\/templates$/.exec(req.url.split("?")[0]);
      if (tplMatch && mytrendTplMode !== "legacy") { // Mytrend template lists (Step 3)
        const cat = tplMatch[1];
        mytrendTplCalls.push({ url: req.url, key: req.headers["x-api-key"], ailab: req.headers["ailabapi-api-key"] });
        const solo = (id, title, category, extra = {}) => ({ id, title, faces: 1, type: "solo", category, duration_s: 8, width: 720, height: 1280, preview_url: `${fakeUrl}/v1/templates/${id}/preview`, section: "main", ...extra });
        if (mytrendTplMode === "all_fail" || (mytrendTplMode === "fail_festival" && cat === "festival")) { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: "boom mtk_test_secret" } })); }
        if (mytrendTplMode === "malformed_dance" && cat === "dance") return res.end(JSON.stringify({ oops: true }));
        const fixture = {
          action: [solo("street_fight", "Street Fight", "action", { width: 1080, height: 1920 }), solo("rider", "Rider", "action")],
          birthday: [solo("birthday_18", "Birthday 18", "birthday")],
          dance: [solo("dance_1", "Dance One", "dance"), solo("dance_2", "Dance Two", "dance")],
          sports: [{ id: "boxer", title: "BOXER", faces: 2, type: "duo", category: "sports", duration_s: 10, width: 1080, height: 1920, preview_url: `${fakeUrl}/v1/templates/boxer/preview`, section: "main", slot_labels: ["Person on the left", "Person on the right"] }],
          festival: mytrendTplMode === "fail_festival" ? [solo("fest_1", "Fest", "festival")] : [],
        };
        if (mytrendTplMode === "wide") {
          fixture.helloween = [solo("helloween", "Helloween", "helloween"), solo("helloween_world", "Helloween_world", "helloween")];
          fixture.general = [solo("btrbgbf", "btrbgbf", "general"), solo("ugtuhgyu", "ugtuhgyu", "general")];
          fixture.uncategorized = [solo("ugtuhgyu", "ugtuhgyu", "uncategorized")];
          fixture.romance_kissing = [{ id: "rk_love", title: "LOVE", faces: 2, type: "duo", category: "romance_kissing", duration_s: 8, width: 720, height: 1280, preview_url: `${fakeUrl}/v1/templates/rk_love/preview`, slot_labels: ["A", "B"] }];
          fixture.festival = [solo("new_year", "New_Year", "festival")];
        }
        const list = [...(fixture[cat] || [])];
        if (mytrendTplMode === "fixture_private" && cat === "dance") {
          list.push(solo("secret_clip", "Secret", "dance", { section: "private" }), solo("adult_dance", "Adult", "dance"), solo("flag_t", "Flag", "dance", { private: true }),
            solo("age_t", "Age", "dance", { min_age: 18 }), solo("romance_kissing", "Romance", "dance"), solo("other_cat_t", "Other", "sports"));
        }
        return res.end(JSON.stringify({ category: cat, templates: list }));
      }
      if (req.method === "GET" && req.url === "/v1/categories") return res.end(JSON.stringify({ categories: [{ id: "dance", count: 2 }] }));
      if (req.method === "GET" && req.url === "/v1/categories/dance/templates") {
        return res.end(JSON.stringify({ templates: [{ id: "t1", name: "Salsa", preview_url: "https://remote.example/salsa.jpg" }, { id: "t2", name: "Tango" }] }));
      }
      if (req.url.startsWith("/v1/")) { // fake external video API
        videoCalls.push({ method: req.method, url: req.url, key: req.headers["x-api-key"] });
        if (req.method === "POST") return res.end(JSON.stringify({ task_id: "vid-1", status: "processing" }));
        const polls = videoCalls.filter((c) => c.method === "GET").length;
        return res.end(JSON.stringify(polls < 2 ? { status: "processing" } : { status: "succeeded", video_url: "https://cdn.video/out.mp4" }));
      }
      if (failNext) {
        failNext = false;
        res.statusCode = 400;
        return res.end(JSON.stringify({ error_code: 400, error_msg: "no body detected", error_detail: { code: "NO_BODY" } }));
      }
      const { fields, files } = parseMultipart(Buffer.concat(chunks), req.headers["content-type"]);
      received.push({ path: req.url, apiKey: req.headers["ailabapi-api-key"], fields, files });
      if (req.url.includes("image-style-conversion")) return res.end(JSON.stringify({ error_code: 0, image: PNG.toString("base64") }));
      if (req.url.includes("ai-image-extender")) return res.end(JSON.stringify({ error_code: 0, data: { binary_data_base64: [PNG.toString("base64")] } }));
      if (req.url.includes("portrait-animation") || req.url.includes("ai-anime-generator") || req.url.includes("ai-square-face-filter") || req.url.includes("ai-face-swap")) {
        return res.end(JSON.stringify({ error_code: 0, task_id: "ail-task-1" }));
      }
      if (req.url.includes("face-attribute-editing")) {
        return res.end(JSON.stringify({ error_code: 0, result: { image: PNG.toString("base64") } }));
      }
      res.end(JSON.stringify({ error_code: 0, data: { image_url: "https://cdn.ailab/result.png" } }));
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;

  mongod = await MongoMemoryServer.create();

  Object.assign(process.env, {
    AILAB_BASE_URL: fakeUrl,
    AILAB_API_KEY: "test-key",
    AILAB_POLL_MS: "10",
    MONGODB_URI: mongod.getUri("effects-test"),
    WELCOME_TOKENS: "25",
    WELCOME_PER_IP: "0", // anti-abuse limits are off for the general tests, the tests at the end turn them on
    REGISTER_RATE_LIMIT_PER_MIN: "0",
    CDN_BASE_URL: "https://cdn.example.com",
    MOCK_AI: "false",
    RESULTS_DIR: "test-results-tmp",
    ADMIN_PASSWORD: "secret-pw",
    VIDEO_API_BASE_URL: fakeUrl,
    VIDEO_API_KEY: "mtk_test_secret",
    VIDEO_POLL_MS: "10",
    VIDEO_RETRY_MS: "5",
    VIDEO_COPY_PREVIEWS: "0", // the preview-copy tests switch it on themselves
    VIDEOS_DIR: "test-results-tmp/videos",
  });
  const { connectDB } = await import("../src/db.js");
  await connectDB();
  const { seedCatalog } = await import("../src/catalog.js");
  await seedCatalog();
  const { createApp } = await import("../src/app.js");
  app = createApp();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
  await new Promise((r) => fake.close(r));
});

// ---- catalog (seeded from the JSON into MongoDB) ----

const gen = (id) => `/api/templates/${id}/generate`;

test("AI Tools category lists the 3 seeded tools", async () => {
  const cats = await request(app).get("/api/categories").expect(200);
  assert.deepEqual(cats.body.data, [{ id: "ai_tools", name: "AI Tools", subTitle: "Explore AI Tools", imageCount: 3 }]);
  const list = await request(app).get("/api/images?category=ai_tools").expect(200);
  assert.deepEqual(list.body.data.map((t) => t.name), ["Change Background", "AI Enhancement", "AI Future You"]);
  const t = list.body.data[2];
  assert.equal(t.endpoint, "/api/image/templates/ai_future_you/generate");
  assert.equal(t.type, "image");
  assert.deepEqual(t.fields, ["action_type", "age", "gender", "quality_control"]);
  assert.match(t.preview_url, /^https:\/\/cdn\.example\.com\/templates\//);
  assert.equal(t.options, undefined);
  await request(app).get("/api/images/nope").expect(404);
});

// ---- generation ----

for (const [id, providerPath] of [
  ["change_background", "/api/cutout/general/universal-background-removal"],
  ["ai_enhancement", "/api/portrait/effects/enhance-face"],
]) {
  test(`POST ${gen(id)} -> ${providerPath}`, async () => {
    received.length = 0;
    const res = await request(app).post(gen(id)).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
    assert.equal(res.body.image, "https://cdn.ailab/result.png");
    assert.equal(res.body.tokens, 15);
    assert.equal(received[0].path, providerPath);
    assert.equal(received[0].apiKey, "test-key");
    assert.deepEqual(received[0].files, ["image"]);
  });
}

test("unknown template -> 404", async () => {
  await request(app).post(gen("nope")).field("device_id", dev()).attach("image", PNG, "p.png").expect(404);
});

test("future-you: age -> V2_AGE, base64 result is hosted", async () => {
  received.length = 0;
  const res = await request(app).post(gen("ai_future_you")).field("device_id", dev()).field("age", "70")
    .attach("image", PNG, "p.png").expect(200);
  assert.equal(received[0].path, "/api/portrait/effects/face-attribute-editing");
  assert.equal(received[0].fields.action_type, "V2_AGE");
  assert.equal(received[0].fields.target, "70");
  assert.match(res.body.image, /\/results\/[\w-]+\.png$/);
});

test("future-you validation", async () => {
  await request(app).post(gen("ai_future_you")).field("device_id", dev()).attach("image", PNG, "p.png").expect(400);
  await request(app).post(gen("ai_future_you")).field("device_id", dev()).field("age", "99").attach("image", PNG, "p.png").expect(400);
});

test("rejects a non-image by content; missing image refunds", async () => {
  await request(app).post(gen("ai_enhancement")).field("device_id", dev())
    .attach("image", Buffer.from("not an image"), { filename: "x.png", contentType: "image/png" }).expect(415);
  await request(app).post("/api/register-device").send({ device_id: "d-refund" }).expect(200);
  const res = await request(app).post(gen("ai_enhancement")).field("device_id", "d-refund").expect(400);
  assert.equal(res.body.code, "IMAGE_REQUIRED");
  const after = await request(app).post("/api/register-device").send({ device_id: "d-refund" }).expect(200);
  assert.equal(after.body.tokens, 25);
});

test("AILab 400 -> 422 with its message, refunded", async () => {
  failNext = true;
  const res = await request(app).post(gen("ai_enhancement")).field("device_id", "d-422").attach("image", PNG, "p.png").expect(422);
  assert.equal(res.body.error, "no body detected");
  const bal = await request(app).post("/api/register-device").send({ device_id: "d-422" }).expect(200);
  assert.equal(bal.body.tokens, 25);
});

test("welcome tokens once, charged per call, 402 when out, device_id required", async () => {
  await request(app).post(gen("ai_enhancement")).field("device_id", "d-tok").attach("image", PNG, "p.png").expect(200);
  await request(app).post(gen("ai_enhancement")).field("device_id", "d-tok").attach("image", PNG, "p.png").expect(200);
  const c = await request(app).post(gen("ai_enhancement")).field("device_id", "d-tok").attach("image", PNG, "p.png").expect(402);
  assert.equal(c.body.code, "INSUFFICIENT_TOKENS");
  assert.equal(c.body.tokens, 5);
  const res = await request(app).post(gen("ai_enhancement")).attach("image", PNG, "p.png").expect(400);
  assert.equal(res.body.code, "DEVICE_ID_REQUIRED");
});

test("MOCK_AI_FREE answers with the mockup, no AILab call", async () => {
  Object.assign(process.env, { MOCK_AI: "true", MOCK_AI_FREE: "true" });
  received.length = 0;
  try {
    const res = await request(app).post(gen("ai_enhancement")).attach("image", PNG, "p.png").expect(200);
    assert.equal(res.body.mock, true);
    assert.equal(received.length, 0);
  } finally {
    Object.assign(process.env, { MOCK_AI: "false", MOCK_AI_FREE: "" });
  }
});

// ---- admin dashboard ----

test("admin needs a login", async () => {
  await request(app).get("/admin/api/templates").expect(401);
  await request(app).post("/admin/api/login").send({ password: "wrong" }).expect(401);
  await request(app).get("/admin/index.html").expect(200);
});

test("admin: create a preset template, upload preview, use it from the app, delete it", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };

  const feats = await request(app).get("/admin/api/features").set(auth).expect(200);
  assert.equal(feats.body.data.length, 12);
  assert.ok(feats.body.data.some((f) => f.id === "ai_hairstyle"));
  assert.equal(feats.body.data.find((f) => f.id === "ai_face_swap").name, "AI Face Swap");
  assert.equal(feats.body.data.find((f) => f.id === "ai_face_swap").num_inputs, 2);

  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "old_you", name: "Old You", tagline: "At 70", category: "ai_tools", feature: "ai_future_you", cost_coins: 7, options: { age: 70 } }).expect(201);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "bad", name: "x", category: "nope", feature: "ai_future_you", cost_coins: 1 }).expect(400);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "bad2", name: "x", category: "ai_tools", feature: "ai_future_you", cost_coins: 1, options: { age: 200 } }).expect(400);
  // a taken id is not an error: the template is saved under old_you_2 (ids stay unique)
  const dup = await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "old_you", name: "dup", category: "ai_tools", feature: "ai_enhancement", cost_coins: 1 }).expect(201);
  assert.equal(dup.body.data.id, "old_you_2");
  await request(app).delete("/admin/api/templates/old_you_2").set(auth).expect(200);

  const up = await request(app).post("/admin/api/templates/old_you/preview").set(auth).attach("image", PNG, "x.png").expect(200);
  assert.equal(up.body.preview_url, "/templates/old_you.png");

  const one = await request(app).get("/api/images/old_you").expect(200);
  assert.equal(one.body.data.cost_coins, 7);
  assert.deepEqual(one.body.data.fields, ["action_type", "gender", "quality_control"]); // age is preset
  assert.equal(one.body.data.preview_url, "https://cdn.example.com/templates/old_you.png");

  received.length = 0;
  const res = await request(app).post(gen("old_you")).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(received[0].fields.target, "70"); // preset used, price 7
  assert.equal(res.body.tokens, 18);

  await request(app).put("/admin/api/templates/old_you").set(auth).send({ active: false }).expect(200);
  await request(app).get("/api/images/old_you").expect(404); // hidden from the app
  await request(app).post(gen("old_you")).field("device_id", dev()).attach("image", PNG, "p.png").expect(404);

  await request(app).delete("/admin/api/templates/old_you").set(auth).expect(200);
  const cats = await request(app).get("/api/categories").expect(200);
  assert.equal(cats.body.data[0].imageCount, 3);
});

// ---- more AILab features (cartoon, anime, painting, face filter, square face, extender) ----

test("admin + app: the new AILab features validate input and return images", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };
  const make = (id, feature, options = {}) =>
    request(app).post("/admin/api/templates").set(auth)
      .send({ id, name: id, category: "ai_tools", feature, cost_coins: 1, options });

  // saving a template with a bad preset is refused
  await make("x_cartoon_bad", "ai_cartoon", { type: "not_a_style" }).expect(400);
  await make("x_filter_bad", "face_filter", { resource_type: 5 }).expect(400);

  // no preset style: the template saves (the app may send "type"), but generating without one is a 400
  await make("x_cartoon_none", "ai_cartoon", {}).expect(201);
  const noType = await request(app).post(gen("x_cartoon_none")).field("device_id", dev()).attach("image", PNG, "p.png").expect(400);
  assert.match(noType.body.error, /type \(style\) is required/);
  assert.deepEqual((await request(app).get("/api/images/x_cartoon_none").expect(200)).body.data.fields, ["type"]);
  await request(app).delete("/admin/api/templates/x_cartoon_none").set(auth).expect(200);

  await make("x_cartoon", "ai_cartoon", { type: "anime" }).expect(201);
  await make("x_anime", "ai_anime", { effect: "pop_art" }).expect(201);
  await make("x_paint", "photo_to_painting", { option: "pencil" }).expect(201);
  await make("x_filter", "face_filter", { resource_type: 10005, strength: 0.5 }).expect(201);
  await make("x_square", "square_face").expect(201);
  await make("x_extend", "image_extender", { left: 0.2 }).expect(201);

  // async (task_id then poll): cartoon, anime, square face -> URL
  for (const [id, path] of [
    ["x_cartoon", "/api/portrait/effects/portrait-animation"],
    ["x_anime", "/api/image/effects/ai-anime-generator"],
    ["x_square", "/api/portrait/effects/ai-square-face-filter"],
  ]) {
    received.length = 0;
    const res = await request(app).post(gen(id)).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
    assert.equal(res.body.image, "https://cdn.ailab/result.png");
    assert.equal(res.body.task_id, "ail-task-1");
    assert.equal(received[0].path, path);
  }
  received.length = 0;
  await request(app).post(gen("x_cartoon")).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(received[0].fields.type, "anime");
  assert.equal(received[0].fields.task_type, "async");

  // base64 answers are saved and served from /results: painting (top-level image), extender (binary_data_base64)
  for (const [id, path, field, value] of [
    ["x_paint", "/api/image/effects/image-style-conversion", "option", "pencil"],
    ["x_extend", "/api/image/editing/ai-image-extender", "left", "0.2"],
  ]) {
    received.length = 0;
    const res = await request(app).post(gen(id)).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
    assert.match(res.body.image, /\/results\/[0-9a-f-]+\.png$/);
    assert.equal(received[0].path, path);
    assert.equal(received[0].fields[field], value);
  }

  // sync URL answer with numeric + optional fields
  received.length = 0;
  const f = await request(app).post(gen("x_filter")).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(f.body.image, "https://cdn.ailab/result.png");
  assert.equal(received[0].fields.resource_type, "10005");
  assert.equal(received[0].fields.strength, "0.5");

  // extender: out-of-range side is a 400 and costs nothing
  const bad = await request(app).post(gen("x_extend")).field("device_id", dev()).field("top", "5").attach("image", PNG, "p.png").expect(400);
  assert.match(bad.body.error, /top must be between 0 and 1/);

  for (const id of ["x_cartoon", "x_anime", "x_paint", "x_filter", "x_square", "x_extend"]) {
    await request(app).delete(`/admin/api/templates/${id}`).set(auth).expect(200);
  }
});

// ---- separate image / video endpoints ----

test("/api/image/* and /api/video/*: separate catalogs and generate routes, old route still works", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };

  await request(app).post("/admin/api/categories").set(auth).send({ id: "clips", name: "Clips" }).expect(201);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "clip_dance", name: "Dance", category: "clips", feature: "video_api", cost_coins: 4, options: { category: "dance" } }).expect(201);

  // image catalog: only image templates/categories
  const imgCats = await request(app).get("/api/image/categories").expect(200);
  assert.deepEqual(imgCats.body.data.map((c) => c.id), ["ai_tools"]);
  const imgList = await request(app).get("/api/image/templates").expect(200);
  assert.ok(imgList.body.data.length >= 3 && imgList.body.data.every((t) => t.type === "image"));
  assert.ok(imgList.body.data.every((t) => t.endpoint.startsWith("/api/image/templates/")));
  await request(app).get("/api/image/templates/clip_dance").expect(404);

  // video catalog: only video templates/categories
  const vidCats = await request(app).get("/api/video/categories").expect(200);
  assert.deepEqual(vidCats.body.data.map((c) => c.id), ["clips"]);
  assert.equal(vidCats.body.data[0].imageCount, 1);
  const vidList = await request(app).get("/api/video/templates?category=clips").expect(200);
  assert.deepEqual(vidList.body.data.map((t) => [t.id, t.type, t.endpoint]), [["clip_dance", "video", "/api/video/templates/clip_dance/generate"]]);
  await request(app).get("/api/video/categories/ai_tools").expect(404);
  await request(app).get("/api/video/templates?category=ai_tools").expect(404);
  const one = await request(app).get("/api/video/templates/clip_dance").expect(200);
  assert.equal(one.body.data.type, "video");
  await request(app).get("/api/video/templates/ai_enhancement").expect(404);

  // generate: each family accepts only its own type, and tells you where the other one lives
  const wrongV = await request(app).post("/api/video/templates/ai_enhancement/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(404);
  assert.equal(wrongV.body.code, "WRONG_TEMPLATE_TYPE");
  assert.match(wrongV.body.error, /\/api\/image\/templates\/ai_enhancement\/generate/);
  const wrongI = await request(app).post("/api/image/templates/clip_dance/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(404);
  assert.match(wrongI.body.error, /\/api\/video\/templates\/clip_dance\/generate/);

  const img = await request(app).post("/api/image/templates/ai_enhancement/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(img.body.image, "https://cdn.ailab/result.png");
  // video templates run through the Mytrend flow: consent is required first (the full flow is tested in the Step 4-7 tests)
  const vid = await request(app).post("/api/video/templates/clip_dance/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(422);
  assert.equal(vid.body.code, "AGE_NOT_CONFIRMED");

  // the old shared route still serves both
  await request(app).post("/api/templates/ai_enhancement/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  const oldV = await request(app).post("/api/templates/clip_dance/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(422);
  assert.equal(oldV.body.code, "AGE_NOT_CONFIRMED"); // the shared route reaches the same video flow

  await request(app).delete("/admin/api/templates/clip_dance").set(auth).expect(200);
  await request(app).delete("/admin/api/categories/clips").set(auth).expect(200);
});

// ---- AI Face Swap (two photos) ----

test("AI Face Swap: two required photos, sent to AILab under their own field names", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "x_swap", name: "Face Swap", category: "ai_tools", feature: "ai_face_swap", cost_coins: 3 }).expect(201);

  const info = (await request(app).get("/api/image/templates/x_swap").expect(200)).body.data;
  assert.equal(info.num_inputs, 2);
  assert.equal(info.type, "image");

  // one photo is not enough, and costs nothing
  const one = await request(app).post("/api/image/templates/x_swap/generate").field("device_id", dev())
    .attach("image_target", PNG, "a.png").expect(400);
  assert.match(one.body.error, /image_template/);
  // the old single "image" field is not accepted for this feature
  await request(app).post("/api/image/templates/x_swap/generate").field("device_id", dev()).attach("image", PNG, "a.png").expect(400);

  received.length = 0;
  const res = await request(app).post("/api/image/templates/x_swap/generate").field("device_id", dev())
    .attach("image_target", PNG, "a.png").attach("image_template", PNG, "b.png").expect(200);
  assert.equal(res.body.image, "https://cdn.ailab/result.png");
  assert.equal(res.body.task_id, "ail-task-1");
  assert.equal(received[0].path, "/api/portrait/editing/ai-face-swap");
  assert.deepEqual(received[0].files.sort(), ["image_target", "image_template"]);

  await request(app).delete("/admin/api/templates/x_swap").set(auth).expect(200);
});

// ---- /v1 (X-API-Key, async tasks) ----

const waitTask = async (key, id) => {
  for (let i = 0; i < 100; i++) {
    const r = await request(app).get(`/v1/generate/${id}`).set("X-API-Key", key).expect(200);
    if (r.body.status !== "processing") return r.body;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error("task did not finish");
};

test("v1: keys, categories, generate + poll, charging and refund", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };

  await request(app).get("/v1/categories").expect(200); // public catalog
  await request(app).get("/v1/categories/ai_tools/templates").expect(200);
  await request(app).post("/v1/categories/ai_tools/generate").attach("image", PNG, "p.png").expect(401);
  await request(app).get("/v1/generate/x").expect(401);
  await request(app).get("/v1/generate/x").set("X-API-Key", "lumo_00000000_" + "0".repeat(48)).expect(401);

  const made = await request(app).post("/admin/api/api-users").set(auth).send({ name: "Acme", credits: 25 }).expect(201);
  const key = made.body.key;
  assert.match(key, /^lumo_[a-f0-9]{8}_[a-f0-9]{48}$/);
  const keyId = made.body.data.id;
  const listed = await request(app).get("/admin/api/api-users").set(auth).expect(200);
  assert.ok(!JSON.stringify(listed.body).includes(key.split("_")[2]), "secret is never listed");
  const hdr = { "X-API-Key": key };

  const cats = await request(app).get("/v1/categories").set(hdr).expect(200);
  assert.deepEqual(cats.body.categories.find((c) => c.id === "ai_tools").count >= 3, true);
  const tpls = await request(app).get("/v1/categories/ai_tools/templates").set(hdr).expect(200);
  assert.equal(tpls.body.templates[0].id, "change_background");
  await request(app).get("/v1/categories/nope/templates").set(hdr).expect(404);
  await request(app).post("/v1/categories/nope/generate").set(hdr).attach("image", PNG, "p.png").expect(404);
  await request(app).post("/v1/categories/ai_tools/generate?template=zzz").set(hdr).attach("image", PNG, "p.png").expect(404);

  // default template = first of the category (10 coins); answered 202, result by polling
  received.length = 0;
  const started = await request(app).post("/v1/categories/ai_tools/generate").set(hdr).attach("image", PNG, "p.png").expect(202);
  assert.equal(started.body.status, "processing");
  assert.equal(started.body.credits, 15);
  const done = await waitTask(key, started.body.task_id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.image, "https://cdn.ailab/result.png");
  assert.equal(received[0].path, "/api/cutout/general/universal-background-removal");

  // validation is synchronous and costs nothing
  await request(app).post("/v1/categories/ai_tools/generate?template=ai_future_you").set(hdr).attach("image", PNG, "p.png").expect(400);
  await request(app).post("/v1/categories/ai_tools/generate").set(hdr).expect(400);
  // chosen template + per-request field; base64 result is hosted
  const fy = await request(app).post("/v1/categories/ai_tools/generate?template=ai_future_you").set(hdr).field("age", "60").attach("image", PNG, "p.png").expect(202);
  assert.equal(fy.body.credits, 5);
  const fyDone = await waitTask(key, fy.body.task_id);
  assert.match(fyDone.image, /\/results\/[\w-]+\.png$/);

  // not enough credits (5 < 10)
  const poor = await request(app).post("/v1/categories/ai_tools/generate").set(hdr).attach("image", PNG, "p.png").expect(402);
  assert.equal(poor.body.error.code, "INSUFFICIENT_CREDITS");

  // upstream failure -> task failed, credits refunded
  await request(app).put(`/admin/api/api-users/${keyId}`).set(auth).send({ add_credits: 5 }).expect(200);
  failNext = true;
  const bad = await request(app).post("/v1/categories/ai_tools/generate").set(hdr).attach("image", PNG, "p.png").expect(202);
  const failed = await waitTask(key, bad.body.task_id);
  assert.equal(failed.status, "failed");
  const after = (await request(app).get("/admin/api/api-users").set(auth)).body.data.find((u) => u.id === keyId);
  assert.equal(after.credits, 10);

  // a key cannot read another key's task
  const other = await request(app).post("/admin/api/api-users").set(auth).send({ name: "Other" }).expect(201);
  await request(app).get(`/v1/generate/${started.body.task_id}`).set("X-API-Key", other.body.key).expect(404);

  // disable / delete
  await request(app).put(`/admin/api/api-users/${keyId}`).set(auth).send({ active: false }).expect(200);
  await request(app).get("/v1/generate/x").set(hdr).expect(403);
  await request(app).delete(`/admin/api/api-users/${keyId}`).set(auth).expect(200);
  await request(app).get("/v1/generate/x").set(hdr).expect(401);
});

test("admin: import the video platform catalog (idempotent) and list it in the app", async () => {
  mytrendMode = "dance";
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };
  const raw = await request(app).get("/admin/api/video/raw").set(auth).expect(200);
  assert.deepEqual(raw.body.categories, [{ id: "dance", count: 2 }]);
  const rawT = await request(app).get("/admin/api/video/raw?category=dance").set(auth).expect(200);
  assert.equal(rawT.body.templates.length, 2);
  await request(app).get("/admin/api/video/raw?category=../x").set(auth).expect(400);
  const r1 = await request(app).post("/admin/api/video/import").set(auth).send({ cost_coins: 15 }).expect(200);
  assert.deepEqual([r1.body.categories, r1.body.templates], [1, 2]);
  const r2 = await request(app).post("/admin/api/video/import").set(auth).send({}).expect(200);
  assert.deepEqual([r2.body.categories, r2.body.templates, r2.body.skipped], [0, 0, 2]);
  const cats = await request(app).get("/api/categories").expect(200);
  assert.equal(cats.body.data.find((c) => c.id === "dance").imageCount, 2);
  const list = await request(app).get("/api/images?category=dance").expect(200);
  const salsa = list.body.data.find((t) => t.id === "dance_t1");
  assert.equal(salsa.feature, "video_api");
  assert.equal(salsa.cost_coins, 15);
  assert.equal(salsa.preview_url, "https://remote.example/salsa.jpg");
  assert.equal(list.body.data.find((t) => t.id === "dance_t2").name, "Tango");
  mytrendMode = "ok";
});


// ---- anti-abuse: welcome tokens per IP, register rate limit ----

const register = (id, ip, extra = {}) =>
  request(app).post("/api/register-device").set("X-Forwarded-For", ip).send({ device_id: id, ...extra });
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("reinstall with the same device_id never gives the welcome tokens again", async () => {
  const id = "reinstall-dev";
  assert.equal((await register(id, "198.51.100.1").expect(200)).body.tokens, 25);
  await request(app).post(gen("ai_enhancement")).field("device_id", id).attach("image", PNG, "p.png").expect(200);
  await request(app).post(gen("ai_enhancement")).field("device_id", id).attach("image", PNG, "p.png").expect(200);
  // "reinstall": register again, even from another network and through the alias
  assert.equal((await register(id, "198.51.100.99").expect(200)).body.tokens, 5);
  const alias = await request(app).post("/api/check-free-limit").send({ device_id: id }).expect(200);
  assert.equal(alias.body.tokens, 5);
});

test("WELCOME_PER_IP: after N new devices from one IP, more new devices start with 0 tokens", async () => {
  await withEnv({ WELCOME_PER_IP: "3" }, async () => {
    const ip = "203.0.113.10";
    for (let i = 1; i <= 3; i++) {
      const r = await register(`ipcap-${i}`, ip).expect(200);
      assert.deepEqual(r.body, { success: true, tokens: 25 });
    }
    const blocked = await register("ipcap-4", ip).expect(200); // no error for the app, just no free tokens
    assert.deepEqual(blocked.body, { success: true, tokens: 0 });
    // stays 0 on later calls (no grant "on the next try")
    assert.equal((await register("ipcap-4", "203.0.113.200").expect(200)).body.tokens, 0);
    // existing devices on that IP keep their balance
    assert.equal((await register("ipcap-1", ip).expect(200)).body.tokens, 25);
    // other networks are not affected
    assert.equal((await register("ipcap-other", "203.0.113.11").expect(200)).body.tokens, 25);

    // generate with a brand-new device_id cannot be used to get around the limit
    const g = await request(app).post(gen("ai_enhancement")).set("X-Forwarded-For", ip)
      .field("device_id", "ipcap-gen").attach("image", PNG, "p.png").expect(402);
    assert.equal(g.body.code, "INSUFFICIENT_TOKENS");
    assert.equal(g.body.tokens, 0);

    // stored: welcome_tokens_granted 0 for the blocked device, IP only as a hash
    const Usage = mongoose.model("Usage");
    assert.equal((await Usage.findOne({ device_id: "ipcap-4" }).lean()).welcome_tokens_granted, 0);
    const docs = await mongoose.model("WelcomeIp").find().lean();
    assert.ok(docs.length > 0);
    assert.ok(!JSON.stringify(docs).includes("203.0.113"), "raw IP is never stored");
    assert.ok(docs.every((d) => d.expire_at > new Date()));
  });
});

test("WELCOME_PER_IP: IPv6 counts per /56 network, IPv4-mapped is the IPv4", async () => {
  await withEnv({ WELCOME_PER_IP: "2" }, async () => {
    assert.equal((await register("v6-1", "2401:4900:1c2a:ab01::1").expect(200)).body.tokens, 25);
    assert.equal((await register("v6-2", "2401:4900:1c2a:ab02::7").expect(200)).body.tokens, 25);
    assert.equal((await register("v6-3", "2401:4900:1c2a:abff:1:2:3:4").expect(200)).body.tokens, 0); // same /56
    assert.equal((await register("v6-4", "2401:4900:1c2b:ab00::1").expect(200)).body.tokens, 25); // another /56
    assert.equal((await register("v4m-1", "192.0.2.50").expect(200)).body.tokens, 25);
    assert.equal((await register("v4m-2", "::ffff:192.0.2.50").expect(200)).body.tokens, 25);
    assert.equal((await register("v4m-3", "192.0.2.50").expect(200)).body.tokens, 0);
  });
});

test("WELCOME_PER_IP: concurrent new devices from one IP never exceed the limit", async () => {
  await withEnv({ WELCOME_PER_IP: "3" }, async () => {
    const ip = "203.0.113.20";
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => register(`race-${i}`, ip)));
    assert.ok(res.every((r) => r.status === 200));
    assert.equal(res.filter((r) => r.body.tokens === 25).length, 3);
    assert.equal(res.filter((r) => r.body.tokens === 0).length, 9);
  });
});

test("same new device registering many times at once gets the welcome tokens once and uses one IP slot", async () => {
  await withEnv({ WELCOME_PER_IP: "2" }, async () => {
    const ip = "203.0.113.30";
    const res = await Promise.all(Array.from({ length: 6 }, () => register("same-dev", ip)));
    assert.ok(res.every((r) => r.status === 200 && r.body.tokens === 25));
    assert.equal(await mongoose.model("Usage").countDocuments({ device_id: "same-dev" }), 1);
    // released slots: one more device from this IP still gets the welcome tokens
    assert.equal((await register("same-dev-b", ip).expect(200)).body.tokens, 25);
    assert.equal((await register("same-dev-c", ip).expect(200)).body.tokens, 0);
  });
});

test("WELCOME_PER_IP=0 means no limit; WELCOME_TOKENS=0 uses no IP slot", async () => {
  for (let i = 0; i < 8; i++) assert.equal((await register(`nolimit-${i}`, "203.0.113.40").expect(200)).body.tokens, 25);
  await withEnv({ WELCOME_PER_IP: "1", WELCOME_TOKENS: "0" }, async () => {
    assert.equal((await register("zero-1", "203.0.113.41").expect(200)).body.tokens, 0);
  });
  await withEnv({ WELCOME_PER_IP: "1" }, async () => {
    assert.equal((await register("zero-2", "203.0.113.41").expect(200)).body.tokens, 25); // slot was not used above
  });
});

test("welcome limit fails open: a database error in the IP check still registers the device", async () => {
  const WelcomeIp = mongoose.model("WelcomeIp");
  const orig = WelcomeIp.updateOne;
  WelcomeIp.updateOne = async () => { throw new Error("simulated outage"); };
  const err = console.error;
  console.error = () => {};
  try {
    await withEnv({ WELCOME_PER_IP: "1" }, async () => {
      assert.equal((await register("failopen-1", "203.0.113.50").expect(200)).body.tokens, 25);
    });
  } finally {
    WelcomeIp.updateOne = orig;
    console.error = err;
  }
});

test("REGISTER_RATE_LIMIT_PER_MIN: limits new devices per IP per minute, never existing ones", async () => {
  await withEnv({ REGISTER_RATE_LIMIT_PER_MIN: "3" }, async () => {
    const ip = "203.0.113.60";
    for (let i = 0; i < 3; i++) await register(`rl-${i}`, ip).expect(200);
    const limited = await register("rl-3", ip).expect(429);
    assert.equal(limited.body.success, false);
    assert.equal(limited.body.code, "RATE_LIMITED");
    assert.ok(limited.headers["retry-after"] || limited.headers["ratelimit"]);
    // the app checking an existing device's balance is never limited
    for (let i = 0; i < 10; i++) assert.equal((await register("rl-0", ip).expect(200)).body.tokens, 25);
    // other IPs are fine; invalid bodies still get their 400
    await register("rl-other", "203.0.113.61").expect(200);
    const bad = await request(app).post("/api/register-device").set("X-Forwarded-For", ip).send({}).expect(400);
    assert.equal(bad.body.error.code ?? bad.body.code, "DEVICE_ID_INVALID");
    // the alias shares the same limit
    await request(app).post("/api/check-free-limit").set("X-Forwarded-For", ip).send({ device_id: "rl-alias" }).expect(429);
  });
});

test("startup indexes: unique device_id, unique ip_hash and the TTL on WelcomeIp", async () => {
  const { ensureTokenIndexes } = await import("../src/usage.js");
  await ensureTokenIndexes();
  const idx = await mongoose.model("WelcomeIp").collection.indexes();
  assert.ok(idx.some((i) => i.key.ip_hash === 1 && i.unique));
  assert.ok(idx.some((i) => i.key.expire_at === 1 && i.expireAfterSeconds === 0));
  const u = await mongoose.model("Usage").collection.indexes();
  assert.ok(u.some((i) => i.key.device_id === 1 && i.unique));
});

// ---- admin: give / take coins for an app device ----

let adminAuthCache; // one login for the whole run: the login route is rate limited (20 per 15 min)
async function adminAuth() {
  if (!adminAuthCache) {
    const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
    adminAuthCache = { Authorization: `Bearer ${body.token}` };
  }
  return adminAuthCache;
}
const coins = (auth, id, body) => request(app).post(`/admin/api/devices/${encodeURIComponent(id)}/coins`).set(auth).send(body);
const balanceOf = async (id) => (await request(app).post("/api/register-device").send({ device_id: id }).expect(200)).body.tokens;

test("admin coins: login required for every route", async () => {
  await request(app).get("/admin/api/devices").expect(401);
  await request(app).get("/admin/api/devices/x1").expect(401);
  await request(app).get("/admin/api/coin-transactions").expect(401);
  await request(app).post("/admin/api/devices/x1/coins").send({ amount: 30, reason: "hack" }).expect(401);
  await request(app).post("/admin/api/devices/x1/coins").set({ Authorization: "Bearer 9999999999999.fake" }).send({ amount: 30, reason: "hack" }).expect(401);
});

test("admin coins: add 30, remove 10, history and the app see the new balance", async () => {
  const auth = await adminAuth();
  await request(app).post("/api/register-device").send({ device_id: "gift-1", platform: "ios", app_version: "2.0" }).expect(200); // 25
  const add = await coins(auth, "gift-1", { amount: 30, reason: "complaint compensation", by: "Piyush" }).expect(200);
  assert.equal(add.body.success, true);
  assert.equal(add.body.tokens, 55);
  assert.equal(add.body.transaction.status, "applied");
  assert.deepEqual([add.body.transaction.balance_before, add.body.transaction.balance_after], [25, 55]);
  assert.equal(await balanceOf("gift-1"), 55); // the app sees it

  const rem = await coins(auth, "gift-1", { amount: -10, reason: "added by mistake" }).expect(200);
  assert.equal(rem.body.tokens, 45);

  const dev = await request(app).get("/admin/api/devices/gift-1").set(auth).expect(200);
  assert.equal(dev.body.data.tokens, 45);
  assert.equal(dev.body.data.platform, "ios");
  assert.equal(dev.body.data.welcome_tokens_granted, 25);
  assert.deepEqual(dev.body.history.map((t) => [t.amount, t.status, t.reason, t.by]),
    [[-10, "applied", "added by mistake", ""], [30, "applied", "complaint compensation", "Piyush"]]);
  const recent = await request(app).get("/admin/api/coin-transactions?limit=5").set(auth).expect(200);
  assert.equal(recent.body.data[0].device_id, "gift-1");
  // the admin's IP is kept in the database (not shown in the API)
  const row = await mongoose.model("CoinTransaction").findOne({ device_id: "gift-1", amount: 30 }).lean();
  assert.ok(row.ip);

  // coins given by the admin can be spent normally
  const g = await request(app).post(gen("ai_enhancement")).field("device_id", "gift-1").attach("image", PNG, "p.png").expect(200);
  assert.equal(g.body.tokens, 35);
});

test("admin coins: balance never goes below 0, the failed try is in the history", async () => {
  const auth = await adminAuth();
  await request(app).post("/api/register-device").send({ device_id: "gift-low" }).expect(200); // 25
  const r = await coins(auth, "gift-low", { amount: -26, reason: "too much" }).expect(400);
  assert.equal(r.body.code, "INSUFFICIENT_BALANCE");
  assert.match(r.body.error, /25 coins/);
  assert.equal(await balanceOf("gift-low"), 25);
  const dev = await request(app).get("/admin/api/devices/gift-low").set(auth).expect(200);
  assert.equal(dev.body.history[0].status, "failed");
  // exactly to 0 is allowed
  assert.equal((await coins(auth, "gift-low", { amount: -25, reason: "reset" }).expect(200)).body.tokens, 0);
});

test("admin coins: invalid input is rejected and changes nothing", async () => {
  const auth = await adminAuth();
  await request(app).post("/api/register-device").send({ device_id: "gift-val" }).expect(200); // 25
  const bad = [
    { amount: 0, reason: "zero" }, { amount: 1.5, reason: "fraction" }, { amount: "abc", reason: "text" },
    { amount: 100001, reason: "too big" }, { amount: -100001, reason: "too big" }, { reason: "no amount" },
    { amount: 30 }, { amount: 30, reason: "ab" }, { amount: 30, reason: "x".repeat(201) }, { amount: 30, reason: "   " },
    { amount: 30, reason: "bad id", request_id: "x" }, { amount: 30, reason: "bad id", request_id: "has space 12345" },
  ];
  for (const body of bad) {
    const r = await coins(auth, "gift-val", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.success, false);
  }
  await coins(auth, "bad id!", { amount: 30, reason: "invalid device" }).expect(400);
  await request(app).post("/admin/api/devices/gift-val/coins").set(auth).set("Content-Type", "application/json").send("{not json").expect(400);
  assert.equal(await balanceOf("gift-val"), 25);
  assert.equal(await mongoose.model("CoinTransaction").countDocuments({ device_id: "gift-val" }), 0);

  // unknown device: 404, the device is NOT created, nothing in the history
  const nf = await coins(auth, "no-such-device", { amount: 30, reason: "typo in id" }).expect(404);
  assert.equal(nf.body.code, "DEVICE_NOT_FOUND");
  assert.equal(await mongoose.model("Usage").countDocuments({ device_id: "no-such-device" }), 0);
  assert.equal(await mongoose.model("CoinTransaction").countDocuments({ device_id: "no-such-device" }), 0);
  await request(app).get("/admin/api/devices/no-such-device").set(auth).expect(404);
});

test("admin coins: same request_id (double click / retry) is applied only once", async () => {
  const auth = await adminAuth();
  await request(app).post("/api/register-device").send({ device_id: "gift-dup" }).expect(200); // 25
  const body = { amount: 30, reason: "double click", request_id: "req-dup-0001" };
  assert.equal((await coins(auth, "gift-dup", body).expect(200)).body.tokens, 55);
  const again = await coins(auth, "gift-dup", body).expect(200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.tokens, 55);
  await coins(auth, "gift-dup", { ...body, amount: 40 }).expect(409); // reused id for another change
  // many at once with one id
  const res = await Promise.all(Array.from({ length: 8 }, () => coins(auth, "gift-dup", { amount: 5, reason: "burst", request_id: "req-burst-0001" })));
  assert.ok(res.every((r) => r.status === 200));
  assert.equal(await balanceOf("gift-dup"), 60);
  assert.equal(await mongoose.model("CoinTransaction").countDocuments({ device_id: "gift-dup", status: "applied" }), 2);
});

test("admin coins: parallel removals never push the balance below 0", async () => {
  const auth = await adminAuth();
  await request(app).post("/api/register-device").send({ device_id: "gift-race" }).expect(200); // 25
  await coins(auth, "gift-race", { amount: 5, reason: "to thirty" }).expect(200); // 30
  const res = await Promise.all(Array.from({ length: 6 }, (_, i) => coins(auth, "gift-race", { amount: -10, reason: "parallel " + i })));
  assert.equal(res.filter((r) => r.status === 200).length, 3);
  assert.equal(res.filter((r) => r.status === 400).length, 3);
  assert.equal(await balanceOf("gift-race"), 0);
  const CT = mongoose.model("CoinTransaction");
  assert.equal(await CT.countDocuments({ device_id: "gift-race", status: "pending" }), 0);
  assert.equal(await CT.countDocuments({ device_id: "gift-race", status: "failed" }), 3);
});

test("admin coins: device search by the start of the id, special characters are literal", async () => {
  const auth = await adminAuth();
  for (const id of ["srch-alpha-1", "srch-alpha-2", "srch-beta-1"]) await request(app).post("/api/register-device").send({ device_id: id }).expect(200);
  const a = await request(app).get("/admin/api/devices?q=srch-alpha").set(auth).expect(200);
  assert.deepEqual(a.body.data.map((d) => d.device_id).sort(), ["srch-alpha-1", "srch-alpha-2"]);
  assert.equal((await request(app).get("/admin/api/devices?q=" + encodeURIComponent(".*")).set(auth).expect(200)).body.data.length, 0);
  assert.equal((await request(app).get("/admin/api/devices?q=alpha").set(auth).expect(200)).body.data.length, 0); // prefix only
  const all = await request(app).get("/admin/api/devices?limit=2").set(auth).expect(200);
  assert.equal(all.body.data.length, 2);
  assert.equal((await request(app).get("/admin/api/devices?limit=abc").set(auth).expect(200)).body.data.length > 2, true);
  const d = all.body.data[0];
  for (const k of ["device_id", "tokens", "platform", "app_version", "welcome_tokens_granted", "created_at", "last_used_at"]) assert.ok(k in d, k);
});

test("admin coins: indexes for production and the dashboard has the Coins tab", async () => {
  const { ensureTokenIndexes } = await import("../src/usage.js");
  await ensureTokenIndexes();
  const ct = await mongoose.model("CoinTransaction").collection.indexes();
  assert.ok(ct.some((i) => i.key.request_id === 1 && i.unique && i.partialFilterExpression));
  assert.ok(ct.some((i) => i.key.device_id === 1 && i.key.createdAt === -1));
  const u = await mongoose.model("Usage").collection.indexes();
  assert.ok(u.some((i) => i.key.createdAt === -1));
  const js = await request(app).get("/admin/admin.js").expect(200);
  assert.match(js.text, /coinsView/);
});


// ---- Step 1: Mytrend connection test (GET /v1/categories?section=main, X-API-Key) ----

async function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(" "));
  try { return { value: await fn(), logs: lines.join("\n") }; } finally { Object.assign(console, orig); }
}

test("mytrend test: admin route needs a login", async () => {
  await request(app).get("/admin/api/video/test").expect(401);
});

test("mytrend test: calls /v1/categories?section=main with X-API-Key and reports the main categories", async () => {
  mytrendMode = "ok";
  mytrendCalls.length = 0;
  const auth = await adminAuth();
  const { value: res, logs } = await captureLogs(() => request(app).get("/admin/api/video/test").set(auth).expect(200));
  assert.deepEqual(mytrendCalls, [{ url: "/v1/categories?section=main", key: "mtk_test_secret" }]);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.http_status, 200);
  assert.equal(res.body.count, 9);
  assert.deepEqual(res.body.expected_missing, []);
  assert.deepEqual(res.body.unexpected, []);
  assert.equal(res.body.private_scope_warning, false);
  assert.ok(!JSON.stringify(res.body).includes("mtk_test_secret"), "key must not be in the response");
  assert.ok(!logs.includes("mtk_test_secret"), "key must not be in the logs");
});

test("mytrend test: base URL with or without /v1 gives the same single /v1 path", async () => {
  const auth = await adminAuth();
  for (const base of [fakeUrl, `${fakeUrl}/v1`, `${fakeUrl}/v1/`, `${fakeUrl}/`]) {
    mytrendCalls.length = 0;
    await withEnv({ VIDEO_API_BASE_URL: base }, async () => {
      const res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
      assert.equal(res.body.ok, true, base);
    });
    assert.equal(mytrendCalls[0].url, "/v1/categories?section=main", base);
  }
});

test("mytrend test: a rejected key gives a sanitized failure (no key, no upstream text)", async () => {
  mytrendMode = "401";
  try {
    const auth = await adminAuth();
    const { value: res, logs } = await captureLogs(() => request(app).get("/admin/api/video/test").set(auth).expect(200));
    assert.equal(res.body.ok, false);
    assert.equal(res.body.http_status, 401);
    assert.match(res.body.message, /rejected the key/);
    const all = JSON.stringify(res.body) + logs;
    assert.ok(!all.includes("mtk_test_secret"));
  } finally { mytrendMode = "ok"; }
});

test("mytrend test: missing key or base URL is reported without calling the API", async () => {
  const auth = await adminAuth();
  mytrendCalls.length = 0;
  await withEnv({ VIDEO_API_KEY: "" }, async () => {
    const res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.deepEqual([res.body.ok, res.body.message], [false, "VIDEO_API_KEY is not set"]);
  });
  await withEnv({ VIDEO_API_BASE_URL: "" }, async () => {
    const res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.deepEqual([res.body.ok, res.body.message], [false, "VIDEO_API_BASE_URL is not set"]);
  });
  assert.equal(mytrendCalls.length, 0);
});

test("mytrend test: unreachable server and empty/partial/private category lists", async () => {
  const auth = await adminAuth();
  await withEnv({ VIDEO_API_BASE_URL: "http://127.0.0.1:1" }, async () => {
    const res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.deepEqual([res.body.ok, res.body.message], [false, "Could not reach the video API"]);
  });
  try {
    mytrendMode = "empty";
    let res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.equal(res.body.ok, false);
    mytrendMode = "partial";
    res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.deepEqual([res.body.ok, res.body.count, res.body.expected_missing.length], [true, 3, 6]);
    mytrendMode = "private";
    res = await request(app).get("/admin/api/video/test").set(auth).expect(200);
    assert.deepEqual([res.body.ok, res.body.private_scope_warning, res.body.unexpected], [true, true, ["romance_kissing"]]);
  } finally { mytrendMode = "ok"; }
});

test("mytrend test: existing import still works with a /v1 base URL (no /v1/v1)", async () => {
  const auth = await adminAuth();
  mytrendMode = "dance";
  try {
    await withEnv({ VIDEO_API_BASE_URL: `${fakeUrl}/v1` }, async () => {
      const raw = await request(app).get("/admin/api/video/raw").set(auth).expect(200);
      assert.deepEqual(raw.body.categories, [{ id: "dance", count: 2 }]);
    });
  } finally { mytrendMode = "ok"; }
});


// ---- Step 2: Mytrend main categories -> Admin Panel categories ----

const CategoryModel = async () => (await import("../src/models/Category.js")).default;
const mytrendMainOnly = () => mytrendCalls.every((c) => c.url === "/v1/categories?section=main");

test("mytrend categories: import needs an admin login", async () => {
  await request(app).get("/admin/api/video/categories/preview").expect(401);
  await request(app).post("/admin/api/video/categories/import").send({}).expect(401);
});

test("mytrend categories: preview writes nothing and marks existing vs new (read from the API, nothing hardcoded)", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  mytrendMode = "ok";
  mytrendCalls.length = 0;
  const before = await Category.countDocuments();
  const res = await request(app).get("/admin/api/video/categories/preview").set(auth).expect(200);
  assert.equal(await Category.countDocuments(), before, "preview must not write");
  assert.ok(mytrendMainOnly() && mytrendCalls.length === 1);
  assert.equal(res.body.items.length, 9);
  assert.equal(res.body.items.find((i) => i.id === "dance").status, "exists"); // imported by an earlier test
  assert.equal(res.body.items.find((i) => i.id === "sports").status, "new");
  assert.equal(res.body.items.find((i) => i.id === "sports").name, "Sports");
});

test("mytrend categories: import creates new ones, keeps existing ones untouched, and is idempotent", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  mytrendMode = "ok";
  await Category.updateOne({ slug: "dance" }, { name: "Dance (edited by admin)", order: 77, active: false });
  const maxOrder = (await Category.findOne().sort({ order: -1 }).lean()).order;
  try {
    const r1 = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.equal(r1.body.fetched, 9);
    assert.equal(r1.body.created.length, 8);
    assert.deepEqual(r1.body.existing, ["dance"]);
    assert.deepEqual(r1.body.created.map((c) => c.slug), ["action", "adventure", "birthday", "festival", "general", "helloween", "sports", "trending"]);
    assert.deepEqual(r1.body.created.map((c) => c.order), Array.from({ length: 8 }, (_, i) => maxOrder + 1 + i)); // API order, after the existing ones
    const dance = await Category.findOne({ slug: "dance" }).lean();
    assert.deepEqual([dance.name, dance.order, dance.active], ["Dance (edited by admin)", 77, false]); // admin edits are kept
    const sports = await Category.findOne({ slug: "sports" }).lean();
    assert.deepEqual([sports.name, sports.active, sports.subTitle], ["Sports", true, ""]);

    const count = await Category.countDocuments();
    const r2 = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.equal(r2.body.created.length, 0);
    assert.equal(r2.body.existing.length, 9);
    assert.equal(await Category.countDocuments(), count, "a repeated import must not add categories");

    // two imports at the same time: still one document per slug
    await Category.deleteOne({ slug: "sports" });
    await Promise.all([1, 2, 3].map(() => request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200)));
    assert.equal(await Category.countDocuments({ slug: "sports" }), 1);

    // the app lists them (no templates yet) and the AILab catalog is unchanged
    const cats = await request(app).get("/api/categories").expect(200);
    assert.ok(cats.body.data.some((c) => c.id === "ai_tools" && c.imageCount === 3));
  } finally {
    await Category.deleteMany({ slug: { $in: ["action", "adventure", "birthday", "festival", "general", "helloween", "sports", "trending"] } });
    await Category.updateOne({ slug: "dance" }, { name: "Dance", order: 1, active: true });
  }
});

test("mytrend categories: a category added later is imported without code changes; private and invalid ones are excluded", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  mytrendMode = "extra";
  const slugs = ["new_season", "spring_fun", "adult_only", "flagged_cat", "section_cat", "age_cat", "romance_kissing", "x"];
  try {
    const prev = await request(app).get("/admin/api/video/categories/preview").set(auth).expect(200);
    assert.deepEqual(prev.body.excluded_private.sort(), ["adult_only", "age_cat", "flagged_cat", "romance_kissing", "section_cat"]);
    const r = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.deepEqual(r.body.created.map((c) => c.slug), ["new_season", "spring_fun"]);
    assert.equal(r.body.created[0].name, "New Season"); // the API's own name wins
    assert.equal(r.body.created[1].name, "Spring Fun"); // otherwise a readable title from the id
    assert.deepEqual(r.body.skipped.sort((a, b) => a.id.localeCompare(b.id)), [{ id: "spring_fun", reason: "duplicate" }, { id: "x", reason: "invalid" }]); // same slug as "Spring Fun" / a 1-char slug is not allowed
    assert.deepEqual(r.body.existing, ["dance"]);
    for (const s of ["adult_only", "flagged_cat", "section_cat", "age_cat", "romance_kissing", "x"]) {
      assert.equal(await Category.countDocuments({ slug: s }), 0, `${s} must not be imported`);
    }
    // selected import: only the ids that were asked for
    await Category.deleteOne({ slug: "new_season" });
    const one = await request(app).post("/admin/api/video/categories/import").set(auth).send({ ids: ["new_season", "adult_only", "nope"] }).expect(200);
    assert.deepEqual(one.body.created.map((c) => c.slug), ["new_season"]);
    assert.deepEqual(one.body.not_found, ["adult_only", "nope"]); // excluded ids are not even listed
    assert.equal(await Category.countDocuments({ slug: "adult_only" }), 0);
    await request(app).post("/admin/api/video/categories/import").set(auth).send({ ids: "all" }).expect(400);
  } finally {
    mytrendMode = "ok";
    await Category.deleteMany({ slug: { $in: slugs } });
  }
});

test("mytrend categories: only section=main is ever requested (no unfiltered fallback)", async () => {
  const auth = await adminAuth();
  mytrendMode = "401";
  mytrendCalls.length = 0;
  try {
    await request(app).get("/admin/api/video/categories/preview").set(auth).expect(502);
    await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(502);
  } finally { mytrendMode = "ok"; }
  assert.ok(mytrendCalls.length >= 2 && mytrendMainOnly());
});

test("mytrend categories: API failures and bad answers change nothing and leak no secret", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  const before = await Category.countDocuments();
  const check = async (mode, status) => {
    mytrendMode = mode;
    const { value: res, logs } = await captureLogs(() => request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(status));
    assert.ok(!(JSON.stringify(res.body) + logs).includes("mtk_test_secret"), `${mode}: key leaked`);
    return res;
  };
  try {
    const rejected = await check("401", 502);
    assert.equal(rejected.body.success, false);
    assert.match(rejected.body.error, /unavailable/);
    await check("malformed", 502);
    // upstream down
    await withEnv({ VIDEO_API_BASE_URL: "http://127.0.0.1:1" }, async () => { await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(502); });
    // key / URL not configured
    await withEnv({ VIDEO_API_KEY: "" }, async () => {
      const { value: res } = await captureLogs(() => request(app).get("/admin/api/video/categories/preview").set(auth));
      assert.equal(res.status, 500);
    });
  } finally { mytrendMode = "ok"; }
  assert.equal(await Category.countDocuments(), before);
});

test("mytrend categories: an empty list imports nothing and is not an error", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  const before = await Category.countDocuments();
  mytrendMode = "empty";
  try {
    const r = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.deepEqual([r.body.fetched, r.body.created.length, r.body.existing.length], [0, 0, 0]);
  } finally { mytrendMode = "ok"; }
  assert.equal(await Category.countDocuments(), before);
});

test("mytrend categories: a category the API stops returning (helloween) is simply not imported, local ones are kept", async () => {
  const Category = await CategoryModel();
  const auth = await adminAuth();
  mytrendMode = "dance";
  try {
    const r = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.deepEqual([r.body.created.length, r.body.existing], [0, ["dance"]]);
    assert.equal(await Category.countDocuments({ slug: "helloween" }), 0);
    assert.equal(await Category.countDocuments({ slug: "ai_tools" }), 1); // AILab categories untouched
  } finally { mytrendMode = "ok"; }
});

test("mytrend categories: the admin page has the Mytrend section and no key", async () => {
  const js = (await request(app).get("/admin/admin.js").expect(200)).text;
  assert.match(js, /Check Mytrend categories/);
  assert.match(js, /\/video\/categories\/import/);
  assert.ok(!/mtk_[A-Za-z0-9]{8}_/.test(js));
});


// ---- Step 3: Mytrend video templates -> Admin Panel templates ----

const TemplateModel = async () => (await import("../src/models/Template.js")).default;
const TPL_SLUGS = ["helloween_helloween", "helloween_helloween_world", "general_btrbgbf", "general_ugtuhgyu", "uncategorized_ugtuhgyu", "romance_kissing_rk_love", "festival_new_year", "action_street_fight", "action_rider", "birthday_birthday_18", "dance_dance_1", "dance_dance_2", "sports_boxer", "festival_fest_1", "dance_secret_clip", "dance_adult_dance", "dance_flag_t", "dance_age_t", "dance_romance_kissing", "dance_other_cat_t"];

/** Makes the local categories exist; returns a function that removes the ones it created. */
async function withLocalCategories(slugs) {
  const Category = await CategoryModel();
  const made = [];
  for (const slug of slugs) {
    if (!(await Category.exists({ slug }))) { await Category.create({ slug, name: slug, order: 900 }); made.push(slug); }
  }
  return () => Category.deleteMany({ slug: { $in: made } });
}
async function tplScenario(mode, slugs, fn) {
  const Template = await TemplateModel();
  const cleanup = await withLocalCategories(slugs);
  mytrendTplMode = mode;
  mytrendMode = "ok";
  mytrendTplCalls.length = 0;
  try { return await fn(Template); } finally {
    mytrendTplMode = "legacy";
    mytrendMode = "ok";
    await Template.deleteMany({ slug: { $in: [...TPL_SLUGS, "legacy_dance"] } });
    await cleanup();
  }
}
const MAIN_CATS = ["action", "birthday", "dance", "sports"];

test("mytrend templates: admin login required", async () => {
  await request(app).get("/admin/api/video/templates/preview").expect(401);
  await request(app).post("/admin/api/video/templates/import").send({}).expect(401);
});

test("mytrend templates: preview reads each main category, maps the fields and writes nothing", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    const before = await Template.countDocuments();
    const ailabCalls = received.length;
    const res = await request(app).get("/admin/api/video/templates/preview").set(auth).expect(200);
    assert.equal(await Template.countDocuments(), before, "preview must not write");
    assert.deepEqual(mytrendTplCalls.map((c) => c.url).sort(), ["action", "adventure", "birthday", "dance", "festival", "general", "helloween", "sports", "trending"].map((c) => `/v1/categories/${c}/templates`));
    assert.ok(mytrendTplCalls.every((c) => c.key === "mtk_test_secret" && c.ailab === undefined), "only the Mytrend key, never an AILab header");
    assert.equal(received.length, ailabCalls, "AILab must not be called");
    assert.deepEqual(res.body.items.map((i) => `${i.category}/${i.id}`).sort(), ["action/rider", "action/street_fight", "birthday/birthday_18", "dance/dance_1", "dance/dance_2", "sports/boxer"]);
    assert.ok(res.body.items.every((i) => i.status === "new"));
    const boxer = res.body.items.find((i) => i.id === "boxer");
    assert.deepEqual([boxer.slug, boxer.name, boxer.faces, boxer.slot_labels, boxer.aspect_ratio, boxer.duration_s], ["sports_boxer", "BOXER", 2, ["Person on the left", "Person on the right"], "9:16", 10]);
    assert.match(boxer.preview_url, /\/v1\/templates\/boxer\/preview$/);
    assert.ok(res.body.items.some((i) => i.id === "birthday_18"), "a template whose id contains 18 is not private");
    assert.deepEqual(res.body.failed_categories, []);
    const one = await request(app).get("/admin/api/video/templates/preview?category=dance").set(auth).expect(200);
    assert.deepEqual(one.body.items.map((i) => i.id), ["dance_1", "dance_2"]);
  });
});

test("mytrend templates: import maps to the existing category, starts inactive, and is idempotent", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    const aiBefore = await Template.find({ feature: { $ne: "video_api" } }).sort({ slug: 1 }).lean();
    const last = await Template.findOne().sort({ order: -1 }).lean();
    const r1 = await request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200);
    assert.deepEqual([r1.body.fetched, r1.body.created.length, r1.body.existing.length], [6, 6, 0]);
    const boxer = await Template.findOne({ slug: "sports_boxer" }).lean();
    assert.deepEqual(
      [boxer.name, boxer.category, boxer.feature, boxer.options, boxer.min_people, boxer.aspect_ratio, boxer.cost_coins, boxer.active, boxer.tagline],
      ["BOXER", "sports", "video_api", { category: "sports", template: "boxer" }, 2, "9:16", 20, false, "2 photos: Person on the left + Person on the right"]);
    assert.match(boxer.preview_url, /\/v1\/templates\/boxer\/preview$/);
    assert.ok(boxer.order > last.order);
    const dance1 = await Template.findOne({ slug: "dance_dance_1" }).lean();
    assert.deepEqual([dance1.category, dance1.options, dance1.min_people, dance1.tagline, dance1.active], ["dance", { category: "dance", template: "dance_1" }, 1, "", false]);

    const count = await Template.countDocuments();
    const r2 = await request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200);
    assert.deepEqual([r2.body.created.length, r2.body.existing.length], [0, 6]);
    assert.equal(await Template.countDocuments(), count, "a repeated import must not add templates");

    await Template.deleteOne({ slug: "dance_dance_2" });
    await Promise.all([1, 2, 3].map(() => request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200)));
    assert.equal(await Template.countDocuments({ slug: "dance_dance_2" }), 1);

    // the app does not list inactive imports, and existing templates are untouched
    const appList = await request(app).get("/api/video/templates?category=dance").expect(200);
    assert.ok(!appList.body.data.some((t) => t.id === "dance_dance_1"));
    const aiAfter = await Template.find({ feature: { $ne: "video_api" } }).sort({ slug: 1 }).lean();
    assert.deepEqual(aiAfter.map((t) => [t.slug, t.name, t.feature, t.active, t.cost_coins]), aiBefore.map((t) => [t.slug, t.name, t.feature, t.active, t.cost_coins]));
  });
});

test("mytrend templates: selective import by ids and by category, with cost and activate", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["dance_1", "nope"], cost_coins: 35, activate: true }).expect(200);
    assert.deepEqual(r.body.created.map((c) => [c.slug, c.active]), [["dance_dance_1", true]]);
    assert.deepEqual(r.body.not_found, ["nope"]);
    const d = await Template.findOne({ slug: "dance_dance_1" }).lean();
    assert.deepEqual([d.cost_coins, d.active], [35, true]);
    const bycat = await request(app).post("/admin/api/video/templates/import").set(auth).send({ category: "sports" }).expect(200);
    assert.deepEqual(bycat.body.created.map((c) => c.slug), ["sports_boxer"]);
    assert.equal(await Template.countDocuments({ slug: "dance_dance_2" }), 0);
    await request(app).post("/admin/api/video/templates/import").set(auth).send({ cost_coins: -1 }).expect(400);
    await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: "all" }).expect(400);
    await request(app).post("/admin/api/video/templates/import").set(auth).send({ category: "../x" }).expect(400);
    await request(app).get("/admin/api/video/templates/preview?category=bad/cat").set(auth).expect(400);
  });
});

test("mytrend templates: private, adult and 18+ templates are never listed or imported", async () => {
  await tplScenario("fixture_private", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    const prev = await request(app).get("/admin/api/video/templates/preview").set(auth).expect(200);
    assert.deepEqual(prev.body.excluded_private.sort(), ["adult_dance", "age_t", "flag_t", "romance_kissing", "secret_clip"]);
    assert.deepEqual(prev.body.items.filter((i) => i.category === "dance").map((i) => i.id), ["dance_1", "dance_2"]); // other_cat_t names another category
    const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["secret_clip", "adult_dance", "flag_t", "age_t", "romance_kissing", "other_cat_t"] }).expect(200);
    assert.deepEqual(r.body.created, []);
    assert.equal(await Template.countDocuments({ slug: { $in: ["dance_secret_clip", "dance_adult_dance", "dance_flag_t", "dance_age_t", "dance_romance_kissing", "dance_other_cat_t"] } }), 0);
  });
});

test("mytrend templates: a category that is not main is refused, and templates need their local category", async () => {
  await tplScenario("fixture", ["dance"], async (Template) => { // no local sports / action / birthday
    const auth = await adminAuth();
    await request(app).get("/admin/api/video/templates/preview?category=romance_kissing").set(auth).expect(404);
    const Category = await CategoryModel();
    const catsBefore = await Category.countDocuments();
    const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200);
    assert.deepEqual(r.body.created.map((c) => c.slug).sort(), ["dance_dance_1", "dance_dance_2"]);
    assert.ok(r.body.skipped.length === 4 && r.body.skipped.every((s) => s.reason === "category_missing"));
    assert.equal(await Template.countDocuments({ slug: "sports_boxer" }), 0);
    assert.equal(await Category.countDocuments(), catsBefore, "templates import must not create categories");
  });
});

test("mytrend templates: an earlier import of the same remote template is recognised (no duplicate)", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    await Template.create({ slug: "legacy_dance", name: "Old import", category: "dance", feature: "video_api", cost_coins: 1, options: { category: "dance", template: "dance_1" } });
    const prev = await request(app).get("/admin/api/video/templates/preview?category=dance").set(auth).expect(200);
    assert.deepEqual(prev.body.items.map((i) => [i.id, i.status]), [["dance_1", "exists"], ["dance_2", "new"]]);
    const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ category: "dance" }).expect(200);
    assert.deepEqual([r.body.created.map((c) => c.id), r.body.existing], [["dance_2"], ["dance_1"]]);
    assert.equal(await Template.countDocuments({ "options.template": "dance_1" }), 1);
  });
});

test("mytrend templates: API failures change nothing and leak no key; one bad category does not stop the others", async () => {
  await tplScenario("fixture", [...MAIN_CATS, "festival"], async (Template) => {
    const auth = await adminAuth();
    const before = await Template.countDocuments();
    const noLeak = (res, logs) => assert.ok(!(JSON.stringify(res.body) + logs).includes("mtk_test_secret"));

    mytrendMode = "401"; // the category list is rejected
    let out = await captureLogs(() => request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(502));
    noLeak(out.value, out.logs);
    mytrendMode = "ok";

    mytrendTplMode = "all_fail"; // every template list fails
    out = await captureLogs(() => request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(502));
    noLeak(out.value, out.logs);
    assert.equal(await Template.countDocuments(), before);

    mytrendTplMode = "fail_festival"; // one category fails
    out = await captureLogs(() => request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200));
    noLeak(out.value, out.logs);
    assert.deepEqual(out.value.body.failed_categories.map((f) => f.category), ["festival"]);
    assert.equal(out.value.body.created.length, 6);

    await Template.deleteMany({ slug: { $in: TPL_SLUGS } });
    mytrendTplMode = "malformed_dance"; // one bad answer
    out = await captureLogs(() => request(app).post("/admin/api/video/templates/import").set(auth).send({}).expect(200));
    assert.deepEqual(out.value.body.failed_categories.map((f) => f.category), ["dance"]);
    assert.equal(out.value.body.created.length, 4);

    await withEnv({ VIDEO_API_KEY: "" }, async () => { // not configured
      await request(app).get("/admin/api/video/templates/preview").set(auth).expect(500);
    });
  });
});

test("mytrend templates: the admin page has the Mytrend templates panel and may play the preview videos", async () => {
  const js = (await request(app).get("/admin/admin.js").expect(200)).text;
  assert.match(js, /Check Mytrend templates/);
  assert.match(js, /\/video\/templates\/import/);
  assert.ok(!/mtk_[A-Za-z0-9]{8}_/.test(js));
  const page = await request(app).get("/admin/index.html").expect(200);
  assert.match(page.headers["content-security-policy"], new RegExp(`media-src 'self' https: blob: ${fakeUrl.replace(/[.]/g, "\\.")}`));
});


// ======================= Steps 4-7: Mytrend video generation =======================

const VideoTaskModel = async () => (await import("../src/models/VideoTask.js")).default;
const UsageModel = async () => (await import("../src/models/Usage.js")).default;
const tasksMod = async () => import("../src/video/tasks.js");
const VIDEOS = path.resolve("test-results-tmp/videos");

/** A minimal but valid PNG header (what the photo check reads): w x h, and a seed so two photos differ. */
function validPng(w = 512, h = 512, seed = 0) {
  const b = Buffer.alloc(200, seed);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12, "ascii"); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
const OKC = { age_confirmed: "true", rights_confirmed: "true" };
const OKC2 = { ...OKC, age_confirmed_2: "true", rights_confirmed_2: "true" };
const startVideo = (slug, device, fields = OKC, photos = [validPng(512, 512, 1)], names = ["image", "image_2"]) => {
  let r = request(app).post(`/api/video/templates/${slug}/generate`).field("device_id", device);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  photos.forEach((ph, i) => { r = r.attach(names[i], ph, `p${i}.png`); });
  return r;
};
async function untilDone(taskId, device, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await request(app).get(`/api/video/tasks/${taskId}?device_id=${device}`).expect(200);
    if (r.body.status === "completed" || (r.body.status === "failed" && r.body.refunded)) return r.body; // a failed task is final once its refund is done
    if (Date.now() > end) throw new Error("task did not finish: " + JSON.stringify(r.body));
    await new Promise((res) => setTimeout(res, 15));
  }
}
const setCoins = async (device, n) => { await request(app).post("/api/register-device").send({ device_id: device }).expect(200); await (await UsageModel()).updateOne({ device_id: device }, { $set: { tokens: n } }); };
async function drainTasks() { // wait until no monitor is left running
  const VideoTask = await VideoTaskModel();
  const { waitFor } = await tasksMod();
  for (const t of await VideoTask.find({ status: { $in: ["queued", "processing"] } }).lean()) await waitFor(t.task_id);
}

async function videoSetup() {
  const Template = await TemplateModel();
  const VideoTask = await VideoTaskModel();
  const base = { category: "dance", feature: "video_api", cost_coins: 20, preview_url: "", active: true };
  await Template.deleteMany({ slug: { $in: ["vt_solo", "vt_duo", "vt_off"] } });
  await Template.create([
    { slug: "vt_solo", name: "Solo", ...base, options: { category: "dance", template: "dance_1" }, min_people: 1 },
    { slug: "vt_duo", name: "Duo", ...base, category: "sports", options: { category: "sports", template: "boxer" }, min_people: 2 },
    { slug: "vt_off", name: "Off", ...base, options: { category: "dance", template: "dance_2" }, active: false },
  ]);
  await VideoTask.deleteMany({});
  genCalls.length = 0; pollCalls.length = 0; upTasks.clear(); mediaHits.clear();
  genMode = "ok"; pollMode = "ok"; dlMode = "ok"; genOnce = 0;
  fs.rmSync(VIDEOS, { recursive: true, force: true });
  return async () => {
    genMode = "ok"; pollMode = "ok"; dlMode = "ok"; genOnce = 0;
    await Template.deleteMany({ slug: { $in: ["vt_solo", "vt_duo", "vt_off"] } });
    await VideoTask.deleteMany({});
  };
}

// ---- consent ----

test("video consent: age and agreement are required for every person; nothing is charged or sent without them", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vc");
    const bad = async (slug, fields, code, photos) => {
      const r = await startVideo(slug, d, fields, photos).expect(422);
      assert.equal(r.body.code, code, JSON.stringify(fields));
      return r;
    };
    await bad("vt_solo", {}, "AGE_NOT_CONFIRMED");
    await bad("vt_solo", { age_confirmed: "true" }, "CONSENT_NOT_CONFIRMED");
    await bad("vt_solo", { age_confirmed: "false", rights_confirmed: "true" }, "AGE_NOT_CONFIRMED");
    await bad("vt_solo", { age_confirmed: "yes", rights_confirmed: "1" }, "AGE_NOT_CONFIRMED"); // only an explicit "true" counts
    const two = [validPng(512, 512, 1), validPng(512, 512, 2)];
    const r2 = await bad("vt_duo", OKC, "AGE_NOT_CONFIRMED", two); // the second person has not confirmed
    assert.match(r2.body.error, /second person/);
    await bad("vt_duo", { ...OKC, age_confirmed_2: "true" }, "CONSENT_NOT_CONFIRMED", two);
    assert.equal(genCalls.length, 0, "Mytrend must not be called");
    assert.equal(await balanceOf(d), 25, "no coins are charged");
    assert.equal(await (await VideoTaskModel()).countDocuments(), 0);
  } finally { await cleanup(); }
});

// ---- photos, template, configuration ----

test("video photos: type, size, two different photos, active template, configured service", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vp");
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(100)]);
    assert.equal((await startVideo("vt_solo", d, OKC, [PNG]).expect(415)).body.code, "UNSUPPORTED_IMAGE"); // no valid PNG header
    assert.equal((await startVideo("vt_solo", d, OKC, [webp]).expect(415)).body.code, "UNSUPPORTED_IMAGE"); // WebP is not accepted by Mytrend
    assert.equal((await startVideo("vt_solo", d, OKC, [validPng(100, 100)]).expect(422)).body.code, "PHOTO_INVALID"); // < 256 px
    assert.equal((await startVideo("vt_solo", d, OKC, [validPng(5000, 800)]).expect(422)).body.code, "PHOTO_INVALID"); // > 4096 px
    assert.equal((await startVideo("vt_solo", d, OKC, []).expect(400)).body.code, "IMAGE_REQUIRED");
    assert.equal((await startVideo("vt_duo", d, OKC2, [validPng(512, 512, 1)]).expect(400)).body.code, "IMAGE_REQUIRED"); // image_2 missing
    assert.equal((await startVideo("vt_duo", d, OKC2, [validPng(512, 512, 1), validPng(512, 512, 1)]).expect(422)).body.code, "SAME_PHOTO");
    assert.equal((await startVideo("vt_off", d).expect(404)).body.code, "TEMPLATE_NOT_FOUND"); // inactive
    assert.equal((await startVideo("vt_solo", d, { ...OKC, request_id: "x" }).expect(400)).body.code, "VALIDATION_ERROR");
    await withEnv({ VIDEO_API_KEY: "" }, async () => {
      assert.equal((await startVideo("vt_solo", d).expect(503)).body.code, "VIDEO_NOT_CONFIGURED");
    });
    assert.equal(genCalls.length, 0);
    assert.equal(await balanceOf(d), 25);
  } finally { await cleanup(); }
});

// ---- generation: single person ----

test("video generation: single person -> 202 task -> polled -> permanent copy; only Mytrend credentials; coins charged once", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vs");
    const ailab = received.length;
    const r = await startVideo("vt_solo", d, { ...OKC, request_id: "req-solo-0001" }).expect(202);
    assert.deepEqual([r.body.success, r.body.created, r.body.cost, r.body.tokens], [true, true, 20, 5]);
    assert.ok(["queued", "processing"].includes(r.body.status));
    assert.equal(r.body.poll_url, `/api/video/tasks/${r.body.task_id}?device_id=${d}`);

    // exactly what the Mytrend documentation asks for
    const call = genCalls.at(-1);
    assert.equal(call.fields.template_id, "dance_1");
    assert.equal(call.fields.age_confirmed, "true");
    assert.equal(call.fields.rights_confirmed, "true");
    assert.equal(call.fields.category, undefined, "template_id and category are never sent together");
    assert.equal(call.fields.image_2, undefined);
    assert.deepEqual(call.files, ["image"]);
    assert.equal(call.key, "mtk_test_secret");
    assert.match(call.endUser, /^lumora-[0-9a-f]{32}$/);
    assert.ok(!call.endUser.includes(d), "the raw device id is not shared with Mytrend");
    assert.equal(call.ailab, undefined, "no AILab credential");

    const fin = await untilDone(r.body.task_id, d);
    assert.deepEqual([fin.status, fin.progress, fin.message], ["completed", 100, "Your video is ready"]);
    assert.match(fin.video, /^https:\/\/cdn\.example\.com\/videos\/[0-9a-f]{32}\.mp4$/);
    const file = path.join(VIDEOS, fin.video.split("/").pop());
    assert.ok(fs.existsSync(file), "a permanent copy exists");
    assert.equal(fs.readFileSync(file).toString("ascii", 4, 8), "ftyp");
    const shown = JSON.stringify(fin) + JSON.stringify(r.body);
    assert.ok(!shown.includes("/media/") && !shown.includes("mtk_") && !shown.includes("up-"), "no Mytrend link, key or task id reaches the app");

    assert.ok(pollCalls.length >= 2 && pollCalls.every((c) => c.key === "mtk_test_secret" && c.endUser === call.endUser && c.ailab === undefined));
    assert.equal(received.length, ailab, "AILab was not called");
    assert.equal(await balanceOf(d), 5, "charged once");
    const t = await (await VideoTaskModel()).findOne({ task_id: r.body.task_id }).lean();
    assert.deepEqual([t.charged, t.refunded, t.cost, t.faces, t.consent.age_confirmed, t.consent.rights_confirmed], [true, false, 20, 1, true, true]);
    assert.ok(t.consent.confirmed_at);
    // the same request again: same task, no new charge, no new call
    const again = await startVideo("vt_solo", d, { ...OKC, request_id: "req-solo-0001" }).expect(200);
    assert.deepEqual([again.body.created, again.body.task_id], [false, r.body.task_id]);
    assert.equal(await balanceOf(d), 5);
    assert.equal(genCalls.length, 1);
    // not enough coins for the next one
    const poor = await startVideo("vt_solo", d).expect(402);
    assert.deepEqual([poor.body.code, poor.body.tokens, poor.body.required], ["INSUFFICIENT_TOKENS", 5, 20]);
    assert.equal(genCalls.length, 1);
  } finally { await cleanup(); }
});

// ---- generation: two people ----

test("video generation: two-person template sends both photos and both confirmations; a solo template ignores image_2", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vd");
    const r = await startVideo("vt_duo", d, OKC2, [validPng(512, 512, 1), validPng(640, 480, 2)]).expect(202);
    const call = genCalls.at(-1);
    assert.equal(call.fields.template_id, "boxer");
    assert.deepEqual(call.files, ["image", "image_2"]);
    assert.deepEqual([call.fields.age_confirmed_2, call.fields.rights_confirmed_2], ["true", "true"]);
    const fin = await untilDone(r.body.task_id, d);
    assert.equal(fin.status, "completed");
    const t = await (await VideoTaskModel()).findOne({ task_id: r.body.task_id }).lean();
    assert.deepEqual([t.faces, t.consent.age_confirmed_2, t.consent.rights_confirmed_2], [2, true, true]);

    const d2 = dev("vd");
    await startVideo("vt_solo", d2, OKC, [validPng(512, 512, 1), validPng(512, 512, 2)]).expect(202);
    assert.deepEqual(genCalls.at(-1).files, ["image"]);
    assert.equal(genCalls.at(-1).fields.age_confirmed_2, undefined);
    await untilDone((await (await VideoTaskModel()).findOne({ device_id: d2 }).lean()).task_id, d2);
  } finally { await cleanup(); }
});

// ---- failures: every one refunds exactly once ----

test("video failures at start: the user is told why and the coins come back", async () => {
  const cleanup = await videoSetup();
  try {
    const VideoTask = await VideoTaskModel();
    const cases = [["start422", 422, "PHOTO_TOO_SMALL", 1], ["start429", 429, "TOO_MANY_JOBS", 1], ["start401", 502, "SERVICE_UNAVAILABLE", 1], ["start503", 502, "SERVICE_UNAVAILABLE", 3]];
    for (const [mode, http, code, calls] of cases) {
      genMode = mode; genCalls.length = 0;
      const d = dev("vf");
      const { value: res, logs } = await captureLogs(() => startVideo("vt_solo", d).expect(http));
      assert.equal(res.body.code, code, mode);
      assert.equal(res.body.tokens, 25, `${mode}: balance in the answer`);
      assert.equal(genCalls.length, calls, `${mode}: attempts`);
      assert.ok(!(JSON.stringify(res.body) + logs).includes("mtk_test_secret"), `${mode}: key leaked`);
      const t = await VideoTask.findOne({ device_id: d }).lean();
      assert.deepEqual([t.status, t.charged, t.refunded, t.refund_done], ["failed", true, true, true], mode);
      assert.equal(await balanceOf(d), 25, `${mode}: refunded once`);
    }
    genMode = "start503_once"; genOnce = 1; genCalls.length = 0; // one blip is retried and the video still starts
    const d = dev("vf");
    const r = await startVideo("vt_solo", d).expect(202);
    assert.equal(genCalls.length, 2);
    assert.equal((await untilDone(r.body.task_id, d)).status, "completed");
    assert.equal((await VideoTask.findOne({ task_id: r.body.task_id }).lean()).attempts, 2);
    assert.equal(await balanceOf(d), 5);
  } finally { await cleanup(); }
});

test("video failures while generating: photo / service / lost task / timeout all refund once; short outages are survived", async () => {
  const cleanup = await videoSetup();
  try {
    const VideoTask = await VideoTaskModel();
    await withEnv({ VIDEO_MAX_WAIT_MS: "400" }, async () => {
      for (const [mode, category, code] of [["photo_fail", "photo", "PHOTO_REJECTED"], ["service_fail", "service", "GENERATION_FAILED"], ["lost", "service", "SERVICE_UNAVAILABLE"], ["stuck", "timeout", "TIMEOUT"]]) {
        pollMode = mode;
        const d = dev("vg");
        const r = await startVideo("vt_solo", d).expect(202);
        const fin = await untilDone(r.body.task_id, d);
        assert.equal(fin.status, "failed", mode);
        assert.deepEqual([fin.error.category, fin.error.code, fin.error.can_retry, fin.refunded], [category, code, true, true], mode);
        if (mode === "photo_fail") assert.equal(fin.error.message, "No usable face found");
        assert.equal(await balanceOf(d), 25, `${mode}: refunded once`);
        const t = await VideoTask.findOne({ task_id: r.body.task_id }).lean();
        assert.deepEqual([t.refunded, t.refund_done], [true, true]);
      }
      pollMode = "transient"; // two 503 answers in a row are not a failure
      const d = dev("vg");
      const r = await startVideo("vt_solo", d).expect(202);
      assert.equal((await untilDone(r.body.task_id, d)).status, "completed");
      assert.equal(await balanceOf(d), 5);
    });
    // a second reconcile never refunds again
    const { reconcileTasks } = await tasksMod();
    assert.equal((await reconcileTasks()).refunds_completed, 0);
  } finally { await cleanup(); }
});

test("video failures while saving: a download that never works fails and refunds; a fresh link is tried", async () => {
  const cleanup = await videoSetup();
  try {
    for (const [mode, expectDone] of [["fail", false], ["bad", false], ["fail_first", true]]) {
      dlMode = mode; mediaHits.clear();
      const d = dev("vm");
      const r = await startVideo("vt_solo", d).expect(202);
      const fin = await untilDone(r.body.task_id, d);
      if (expectDone) {
        assert.equal(fin.status, "completed", mode);
        assert.equal(await balanceOf(d), 5);
      } else {
        assert.equal(fin.status, "failed", mode);
        assert.deepEqual([fin.error.category, fin.refunded], ["storage", true], mode);
        assert.equal(await balanceOf(d), 25, `${mode}: refunded`);
      }
    }
  } finally { await cleanup(); }
});

// ---- duplicates and limits ----

test("video coins: parallel identical requests charge once; a repeated submit seen by Mytrend charges once; 2 running videos at most", async () => {
  const cleanup = await videoSetup();
  try {
    const VideoTask = await VideoTaskModel();
    // 3 taps at the same moment with the same request_id
    const a = dev("vk"); await setCoins(a, 200);
    const outcomes = await Promise.all([1, 2, 3].map(() => startVideo("vt_solo", a, { ...OKC, request_id: "same-tap-0001" })));
    assert.ok(outcomes.every((o) => [200, 202].includes(o.status)), outcomes.map((o) => o.status).join());
    assert.equal(new Set(outcomes.map((o) => o.body.task_id)).size, 1);
    assert.equal(await VideoTask.countDocuments({ device_id: a }), 1);
    assert.equal(genCalls.length, 1);
    await untilDone(outcomes[0].body.task_id, a);
    assert.equal(await balanceOf(a), 180, "exactly one charge");

    // no request_id, but Mytrend recognises the identical running request (created:false)
    genMode = "dedupe"; pollMode = "stuck"; genCalls.length = 0;
    await withEnv({ VIDEO_MAX_WAIT_MS: "500" }, async () => {
      const b = dev("vk"); await setCoins(b, 200);
      const first = await startVideo("vt_solo", b).expect(202);
      const second = await startVideo("vt_solo", b).expect(200);
      assert.deepEqual([second.body.created, second.body.task_id], [false, first.body.task_id]);
      assert.equal(await balanceOf(b), 180, "the repeat was refunded");
      const dup = await VideoTask.findOne({ device_id: b, error_code: "DUPLICATE_SUBMISSION" }).lean();
      assert.deepEqual([dup.status, dup.refunded, dup.refund_done], ["failed", true, true]);

      // at most 2 running videos per device
      genMode = "ok"; genCalls.length = 0;
      const c = dev("vk"); await setCoins(c, 200);
      await startVideo("vt_solo", c, OKC, [validPng(512, 512, 1)]).expect(202);
      await startVideo("vt_duo", c, OKC2, [validPng(512, 512, 1), validPng(512, 512, 2)]).expect(202);
      const third = await startVideo("vt_solo", c, OKC, [validPng(512, 512, 3)]).expect(429);
      assert.deepEqual([third.body.code, third.body.tokens], ["TOO_MANY_JOBS", 160]);
      assert.equal(genCalls.length, 2);
      await drainTasks();
    });
  } finally { await drainTasks(); await cleanup(); }
});

test("video compatibility: wait=true holds the request and answers {success, video}; failures answer an error with the balance", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vw");
    const ok = await startVideo("vt_solo", d, { ...OKC, wait: "true" }).expect(200);
    assert.deepEqual([ok.body.success, ok.body.status, ok.body.tokens], [true, "completed", 5]);
    assert.match(ok.body.video, /\/videos\/[0-9a-f]{32}\.mp4$/);
    pollMode = "photo_fail";
    const d2 = dev("vw");
    const bad = await startVideo("vt_solo", d2, { ...OKC, wait: "true" }).expect(422);
    assert.deepEqual([bad.body.success, bad.body.code, bad.body.tokens], [false, "PHOTO_REJECTED", 25]);
  } finally { await cleanup(); }
});

// ---- status endpoints ----

test("video status: only the device that started a task can see it", async () => {
  const cleanup = await videoSetup();
  try {
    const a = dev("vt"), b = dev("vt");
    const r = await startVideo("vt_solo", a).expect(202);
    await untilDone(r.body.task_id, a);
    await request(app).get(`/api/video/tasks/${r.body.task_id}?device_id=${b}`).expect(404);
    await request(app).get(`/api/video/tasks/${crypto.randomUUID()}?device_id=${a}`).expect(404);
    await request(app).get(`/api/video/tasks/not-an-id?device_id=${a}`).expect(404);
    assert.equal((await request(app).get(`/api/video/tasks/${r.body.task_id}`).expect(400)).body.code, "DEVICE_ID_REQUIRED");
    const mine = await request(app).get(`/api/video/tasks?device_id=${a}`).expect(200);
    assert.deepEqual(mine.body.data.map((t) => t.task_id), [r.body.task_id]);
    assert.equal((await request(app).get(`/api/video/tasks?device_id=${b}`).expect(200)).body.data.length, 0);
  } finally { await cleanup(); }
});

// ---- restart / reconciliation ----

test("video reconcile: running tasks resume, tasks that never started are refunded, unfinished refunds are completed, nothing twice", async () => {
  const cleanup = await videoSetup();
  try {
    const VideoTask = await VideoTaskModel();
    const { reconcileTasks, waitFor } = await tasksMod();
    const d = dev("vr"); await setCoins(d, 0); // pretend three 20-coin videos were paid for
    const base = { device_id: d, template: "vt_solo", remote_category: "dance", remote_template: "dance_1", faces: 1, cost: 20, charged: true, consent: { age_confirmed: true, rights_confirmed: true } };
    upTasks.set("up-resume", { polls: 0, mode: "ok" });
    const resumeId = crypto.randomUUID(), noStartId = crypto.randomUUID(), halfRefundId = crypto.randomUUID();
    await VideoTask.create([
      { ...base, task_id: resumeId, status: "processing", upstream_task_id: "up-resume" },
      { ...base, task_id: noStartId, status: "queued" },
      { ...base, task_id: halfRefundId, status: "failed", refunded: true, refund_done: false, error_code: "X" },
    ]);
    await VideoTask.collection.updateOne({ task_id: halfRefundId }, { $set: { updatedAt: new Date(Date.now() - 3600 * 1000) } });

    const r1 = await reconcileTasks();
    assert.deepEqual([r1.resumed, r1.failed, r1.refunds_completed], [1, 1, 1]);
    await waitFor(resumeId);
    assert.equal((await VideoTask.findOne({ task_id: resumeId }).lean()).status, "completed");
    const none = await VideoTask.findOne({ task_id: noStartId }).lean();
    assert.deepEqual([none.status, none.error_code, none.refunded, none.refund_done], ["failed", "SERVER_RESTARTED", true, true]);
    assert.equal(await balanceOf(d), 40, "two refunds of 20, the resumed video stays paid");

    const r2 = await reconcileTasks();
    assert.deepEqual([r2.resumed, r2.failed, r2.refunds_completed], [0, 0, 0]);
    assert.equal(await balanceOf(d), 40, "a second reconcile changes nothing");
  } finally { await cleanup(); }
});

// ---- admin: tasks, reconcile, sync, page ----

test("admin video tasks: list shows status, consent and coins, never photos, keys or Mytrend links; reconcile works", async () => {
  const cleanup = await videoSetup();
  try {
    await request(app).get("/admin/api/video/tasks").expect(401);
    await request(app).post("/admin/api/video/tasks/reconcile").send({}).expect(401);
    const auth = await adminAuth();
    const d = dev("va");
    const r = await startVideo("vt_solo", d).expect(202);
    await untilDone(r.body.task_id, d);
    const res = await request(app).get("/admin/api/video/tasks").set(auth).expect(200);
    const row = res.body.data.find((t) => t.task_id === r.body.task_id);
    assert.deepEqual([row.status, row.faces, row.cost, row.charged, row.refunded, row.consent.age, row.consent.rights], ["completed", 1, 20, true, false, true, true]);
    assert.match(row.video_url, /^\/videos\/[0-9a-f]{32}\.mp4$/);
    assert.ok(res.body.counts.completed >= 1);
    const shown = JSON.stringify(res.body);
    assert.ok(!shown.includes("mtk_") && !shown.includes("/media/") && !/up-\d/.test(shown));
    assert.equal((await request(app).get("/admin/api/video/tasks?status=completed").set(auth).expect(200)).body.data.every((t) => t.status === "completed"), true);
    await request(app).get("/admin/api/video/tasks?status=bogus").set(auth).expect(400);
    const rec = await request(app).post("/admin/api/video/tasks/reconcile").set(auth).send({}).expect(200);
    assert.deepEqual([rec.body.resumed, rec.body.failed, rec.body.refunds_completed], [0, 0, 0]);
  } finally { await cleanup(); }
});

test("admin template sync: dry run writes nothing; apply changes only Mytrend-owned fields; missing ones are switched off only on request", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    await request(app).post("/admin/api/video/templates/sync").send({}).expect(401);
    await request(app).post("/admin/api/video/templates/import").set(auth).send({ cost_coins: 33, activate: true }).expect(200);
    await Template.updateOne({ slug: "dance_dance_1" }, { $set: { preview_url: `${fakeUrl}/old/preview`, min_people: 2, name: "My own name", cost_coins: 99 } }); // stale Mytrend preview
    await Template.updateOne({ slug: "dance_dance_2" }, { $set: { preview_url: "https://cdn.example.com/templates/custom.jpg" } }); // uploaded by the admin
    await Template.create({ slug: "dance_gone", name: "Gone", category: "dance", feature: "video_api", cost_coins: 5, options: { category: "dance", template: "gone_tpl" } });
    try {
      const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
      assert.equal(dry.body.applied, false);
      assert.deepEqual(dry.body.updated.map((u) => [u.slug, u.fields.sort()]), [["dance_dance_1", ["min_people", "preview_url"]]]);
      assert.ok(dry.body.removed.map((r) => r.slug).includes("dance_gone")); // (earlier tests also left old-style imports that are not in this fixture)
      assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).min_people, 2, "a dry run writes nothing");

      const applied = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
      assert.equal(applied.body.applied, true);
      const t = await Template.findOne({ slug: "dance_dance_1" }).lean();
      assert.deepEqual([t.min_people, t.name, t.cost_coins, t.active], [1, "My own name", 99, true], "name, price and active are never touched");
      assert.match(t.preview_url, /\/v1\/templates\/dance_1\/preview$/);
      assert.equal((await Template.findOne({ slug: "dance_dance_2" }).lean()).preview_url, "https://cdn.example.com/templates/custom.jpg");
      assert.equal((await Template.findOne({ slug: "dance_gone" }).lean()).active, true, "not switched off unless asked");

      const off = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true, deactivate_missing: true }).expect(200);
      assert.ok(off.body.deactivated.includes("dance_gone"));
      assert.equal((await Template.findOne({ slug: "dance_gone" }).lean()).active, false);
      assert.equal((await Template.findOne({ slug: "sports_boxer" }).lean()).active, true);
    } finally {
      await Template.deleteOne({ slug: "dance_gone" });
      await Template.updateMany({ slug: { $in: ["dance_t1", "dance_t2"] } }, { $set: { active: true } });
    }
  });
});

// ---- the rest of the system is untouched ----

test("video flow does not disturb AILab: image templates still work, the retired video stub is explicit, the admin page and nginx are updated", async () => {
  const cleanup = await videoSetup();
  try {
    const d = dev("vx");
    received.length = 0;
    const img = await request(app).post("/api/image/templates/ai_enhancement/generate").field("device_id", d).attach("image", PNG, "p.png").expect(200);
    assert.equal(img.body.image, "https://cdn.ailab/result.png");
    assert.equal(received.length, 1, "AILab was called for the image template");
    assert.equal(genCalls.length, 0, "Mytrend was not");
    const feats = (await request(app).get("/admin/api/features").set(await adminAuth()).expect(200)).body.data.map((f) => f.id);
    assert.ok(feats.includes("video_api") && feats.includes("ai_face_swap") && feats.includes("ai_enhancement"));

    const { runVideo } = await import("../src/video/client.js");
    await assert.rejects(runVideo(), (e) => e.status === 501 && e.code === "VIDEO_NOT_SUPPORTED_HERE");

    const js = (await request(app).get("/admin/admin.js").expect(200)).text;
    for (const needle of ["Test connection", "Reconcile stuck tasks", "/video/templates/sync", "/video/tasks"]) assert.ok(js.includes(needle), needle);
    assert.ok(!js.includes("Import from video platform"), "the old uncontrolled import button is gone");
    assert.ok(!/mtk_[A-Za-z0-9]{8}_/.test(js));
    assert.match(fs.readFileSync("deploy/nginx.conf", "utf8"), /client_max_body_size 25m/);
    assert.match(fs.readFileSync(".gitignore", "utf8"), /public\/videos\//);
  } finally {
    await cleanup();
    fs.rmSync(VIDEOS, { recursive: true, force: true });
  }
});


// ======================= Gap fix: stored video details + https preview copies =======================

test("gap fix: duration, size and slot labels are stored on import, listed for the admin and the app, and backfilled by sync", async () => {
  await tplScenario("fixture", MAIN_CATS, async (Template) => {
    const auth = await adminAuth();
    await request(app).post("/admin/api/video/templates/import").set(auth).send({ activate: true }).expect(200);
    const boxer = await Template.findOne({ slug: "sports_boxer" }).lean();
    assert.deepEqual([boxer.duration_s, boxer.width, boxer.height, boxer.slot_labels, boxer.min_people], [10, 1080, 1920, ["Person on the left", "Person on the right"], 2]);
    const dance1 = await Template.findOne({ slug: "dance_dance_1" }).lean();
    assert.deepEqual([dance1.duration_s, dance1.width, dance1.height, dance1.slot_labels], [8, 720, 1280, []]);

    // admin list: video templates carry the details, AILab templates are unchanged (no new keys)
    const list = (await request(app).get("/admin/api/templates").set(auth).expect(200)).body.data;
    const b = list.find((t) => t.id === "sports_boxer");
    assert.deepEqual([b.duration_s, b.width, b.height, b.slot_labels], [10, 1080, 1920, ["Person on the left", "Person on the right"]]);
    const ai = list.find((t) => t.feature !== "video_api");
    assert.ok(!("duration_s" in ai) && !("slot_labels" in ai), "AILab templates keep their old shape");
    // the app sees the same details on active video templates
    const app1 = (await request(app).get("/api/video/templates?category=sports").expect(200)).body.data.find((t) => t.id === "sports_boxer");
    assert.deepEqual([app1.duration_s, app1.width, app1.height, app1.slot_labels, app1.min_people], [10, 1080, 1920, ["Person on the left", "Person on the right"], 2]);

    // templates imported before this change have none of them: sync finds and fills them
    await Template.updateOne({ slug: "dance_dance_1" }, { $unset: { duration_s: 1, width: 1, height: 1, slot_labels: 1 } });
    await Template.updateOne({ slug: "sports_boxer" }, { $set: { slot_labels: ["x"] } });
    const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
    const fields = (slug) => dry.body.updated.find((u) => u.slug === slug)?.fields.sort();
    assert.deepEqual(fields("dance_dance_1"), ["duration_s", "height", "width"]);
    assert.deepEqual(fields("sports_boxer"), ["slot_labels"]);
    assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).duration_s, undefined, "a dry run writes nothing");
    await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
    const fixed = await Template.findOne({ slug: "dance_dance_1" }).lean();
    assert.deepEqual([fixed.duration_s, fixed.width, fixed.height], [8, 720, 1280]);
    assert.deepEqual((await Template.findOne({ slug: "sports_boxer" }).lean()).slot_labels, ["Person on the left", "Person on the right"]);
    const again = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
    assert.ok(!again.body.updated.some((u) => ["dance_dance_1", "sports_boxer"].includes(u.slug)), "nothing left to change");
  });
});

const copyOnEnv = { VIDEO_COPY_PREVIEWS: "1" };
const PREVIEW_DIR = path.join(VIDEOS, "previews");
const MP4_SIZE = MP4.length; // what the fake Mytrend serves for every preview

test("gap fix: previews are copied to our own storage on import (https-safe), only from the Mytrend host, and never twice", async () => {
  await withEnv(copyOnEnv, async () => {
    previewMode = "mp4";
    previewCalls.length = 0;
    try {
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["boxer", "dance_1"] }).expect(200);
        assert.deepEqual([r.body.created.length, r.body.previews_copied, r.body.previews_failed, r.body.preview_failures], [2, 2, 0, []]);
        assert.ok(previewCalls.every((c) => c.key === undefined), "the Mytrend key is not sent for previews");
        const boxer = await Template.findOne({ slug: "sports_boxer" }).lean();
        assert.equal(boxer.preview_url, `/videos/previews/sports_boxer-${MP4_SIZE}.mp4`);
        assert.equal(boxer.preview_copy, boxer.preview_url);
        assert.ok(!JSON.stringify(boxer).includes(fakeUrl), "no http Mytrend link is left on a copied template");
        assert.equal(fs.readFileSync(path.join(PREVIEW_DIR, `sports_boxer-${MP4_SIZE}.mp4`)).subarray(4, 8).toString(), "ftyp");
        assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).active, false, "imports stay inactive");

        // a repeated import and a sync do not download again, and do not turn the copy back into the http link
        const calls = previewCalls.length;
        await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["boxer", "dance_1"] }).expect(200);
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        assert.ok(!dry.body.updated.some((u) => ["sports_boxer", "dance_dance_1"].includes(u.slug)));
        assert.ok(!dry.body.previews.some((p) => ["sports_boxer", "dance_dance_1"].includes(p.slug)), "a working https copy is not listed for change");
        assert.ok(dry.body.previews_kept >= 2);
        await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        assert.equal(previewCalls.length, calls);
        assert.equal((await Template.findOne({ slug: "sports_boxer" }).lean()).preview_url, boxer.preview_url);

        // a link on another host is never fetched
        const { copyPreview, probePreview } = await import("../src/video/templates.js");
        for (const bad of ["http://127.0.0.1:9/v1/templates/x/preview", "file:///etc/passwd", "", "nonsense"]) {
          assert.equal((await copyPreview(bad, "evil")).ok, false);
          assert.equal((await probePreview(bad)).ok, false);
        }
        assert.equal(previewCalls.length, calls);
      });
    } finally {
      previewMode = "off";
      fs.rmSync(PREVIEW_DIR, { recursive: true, force: true });
    }
  });
});

test("gap fix: when a preview cannot be copied the import still works, no http link is stored, and the next sync copies it", async () => {
  await withEnv(copyOnEnv, async () => {
    previewMode = "fail";
    previewCalls.length = 0;
    try {
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ category: "dance" }).expect(200);
        assert.deepEqual([r.body.created.length, r.body.previews_copied, r.body.previews_failed], [2, 0, 2]);
        assert.deepEqual(r.body.preview_failures.map((f) => f.slug).sort(), ["dance_dance_1", "dance_dance_2"]);
        assert.ok(r.body.preview_failures.every((f) => /download from Mytrend failed/.test(f.reason) && !f.reason.includes("mtk_")));
        assert.ok(previewCalls.length >= 6, `each preview is tried 3 times (${previewCalls.length} calls)`);
        const t = await Template.findOne({ slug: "dance_dance_1" }).lean();
        assert.equal(t.preview_url, "", "never the plain-http Mytrend link");
        assert.equal(t.preview_copy, undefined);

        // dry run: Mytrend's preview is down, so nothing would change and the list says why
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        const row = dry.body.previews.find((p) => p.slug === "dance_dance_1");
        assert.deepEqual([row.status, row.old_url, row.new_url], ["unreachable", "", ""]);
        assert.ok(!dry.body.updated.some((u) => u.slug === "dance_dance_1"));
        const failed = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        assert.ok(failed.body.previews_failed >= 0 && failed.body.previews_copied === 0);
        assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).preview_url, "");

        // Mytrend is back: the list shows old and new URL, apply copies, and an admin's own preview is left alone
        previewMode = "mp4";
        await Template.updateOne({ slug: "dance_dance_2" }, { $set: { preview_url: "https://cdn.example.com/templates/custom.jpg" } });
        const dry2 = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        const row2 = dry2.body.previews.find((p) => p.slug === "dance_dance_1");
        assert.deepEqual([row2.status, row2.old_url, row2.new_url], ["will_copy", "", `/videos/previews/dance_dance_1-${MP4_SIZE}.mp4`]);
        assert.ok(!dry2.body.previews.some((p) => p.slug === "dance_dance_2"), "a custom https preview is not even listed");
        assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).preview_url, "", "the dry run wrote nothing");
        const ok = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        assert.equal(ok.body.previews.find((p) => p.slug === "dance_dance_1").new_url, row2.new_url, "the URL shown before apply is the one stored");
        assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).preview_url, row2.new_url);
        assert.equal((await Template.findOne({ slug: "dance_dance_2" }).lean()).preview_url, "https://cdn.example.com/templates/custom.jpg");
      });
    } finally {
      previewMode = "off";
      fs.rmSync(PREVIEW_DIR, { recursive: true, force: true });
    }
  });
});

test("preview repair on a production-like catalog: only empty / plain-http previews of templates Mytrend lists are repaired; nothing is deleted or switched off", async () => {
  await withEnv(copyOnEnv, async () => {
    previewMode = "mp4";
    previewCalls.length = 0;
    const slugs = ["dance_dance_1", "dance_dance_2", "action_street_fight", "action_rider", "birthday_birthday_18", "sports_boxer", "general_hug", "helloween_helloween", "romance_kissing_rk_love", "romance_kissing_rk_room_kiss"];
    try {
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        const http = (id) => `${fakeUrl}/v1/templates/${id}/preview`;
        const WORKING = "https://lumoraai.blr1.digitaloceanspaces.com/templates/already-ok.mp4";
        const mk = (slug, category, template, preview_url) => ({ slug, name: slug, category, feature: "video_api", cost_coins: 20, active: true, preview_url, options: { category, template } });
        await Template.deleteMany({ slug: { $in: slugs } });
        await Template.create([
          mk("dance_dance_1", "dance", "dance_1", ""), // empty, on Mytrend: repair
          mk("dance_dance_2", "dance", "dance_2", ""),
          mk("action_street_fight", "action", "street_fight", http("street_fight")), // plain http: repair
          mk("action_rider", "action", "rider", WORKING), // working https: never touched
          mk("birthday_birthday_18", "birthday", "birthday_18", http("birthday_18")),
          { ...mk("sports_boxer", "sports", "boxer", ""), min_people: 1 }, // wrong photo count too
          mk("general_hug", "general", "hug", ""), // empty, Mytrend does not list it: cannot be repaired
          mk("helloween_helloween", "helloween", "helloween", ""),
          mk("romance_kissing_rk_love", "romance_kissing", "rk_love", http("rk_love")), // private 18+ category: never fetched, copied or changed
          mk("romance_kissing_rk_room_kiss", "romance_kissing", "rk_room_kiss", ""),
        ]);
        const before = await Template.find({ slug: { $in: slugs } }).sort({ slug: 1 }).lean();
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        const st = (slug) => dry.body.previews.find((p) => p.slug === slug);
        assert.deepEqual(["dance_dance_1", "dance_dance_2", "action_street_fight", "birthday_birthday_18", "sports_boxer"].map((s) => st(s).status), Array(5).fill("will_copy"));
        assert.deepEqual(["general_hug", "helloween_helloween", "romance_kissing_rk_room_kiss", "romance_kissing_rk_love"].map((s) => st(s).status), Array(4).fill("not_on_mytrend"));
        assert.equal(st("action_rider"), undefined, "a working https preview is not listed");
        assert.equal(st("action_street_fight").old_url, http("street_fight"));
        assert.equal(st("action_street_fight").new_url, `/videos/previews/action_street_fight-${MP4_SIZE}.mp4`);
        assert.ok(dry.body.previews.every((p) => p.slug && "old_url" in p && "new_url" in p && p.status && p.detail), "every row has old URL, new URL, status and a reason");
        assert.deepEqual(await Template.find({ slug: { $in: slugs } }).sort({ slug: 1 }).lean(), before, "the dry run wrote nothing");
        assert.ok(!previewCalls.some((c) => /rk_|hug|helloween/.test(c.id)), "templates Mytrend does not list (or private ones) are never fetched");

        const applied = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        assert.deepEqual([applied.body.previews_copied, applied.body.previews_failed], [5, 0]);
        const after = Object.fromEntries((await Template.find({ slug: { $in: slugs } }).lean()).map((t) => [t.slug, t]));
        for (const s of ["dance_dance_1", "dance_dance_2", "action_street_fight", "birthday_birthday_18", "sports_boxer"]) {
          assert.equal(after[s].preview_url, `/videos/previews/${s}-${MP4_SIZE}.mp4`, s);
          assert.ok(!after[s].preview_url.startsWith("http:"), "no http preview in production data");
        }
        assert.equal(after.action_rider.preview_url, WORKING, "an existing working https preview is never overwritten");
        assert.equal(after.sports_boxer.min_people, 2);
        for (const s of ["general_hug", "helloween_helloween", "romance_kissing_rk_room_kiss"]) assert.equal(after[s].preview_url, "", s + " stays as it was");
        assert.equal(after.romance_kissing_rk_love.preview_url, http("rk_love"), "the private template is not touched");
        assert.ok(slugs.every((s) => after[s] && after[s].active === true), "nothing deleted and nothing switched off");
        for (const k of ["name", "category", "options", "cost_coins", "feature"]) {
          assert.deepEqual(slugs.map((s) => after[s][k]), slugs.map((s) => before.find((x) => x.slug === s)[k]), `${k} is unchanged`);
        }
        const again = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        assert.ok(!again.body.previews.some((p) => p.status === "will_copy"), "a second run has nothing left to copy");
      });
    } finally {
      previewMode = "off";
      await (await TemplateModel()).deleteMany({ slug: { $in: slugs } });
      fs.rmSync(PREVIEW_DIR, { recursive: true, force: true });
    }
  });
});

// ---- Spaces: a local S3-compatible server stands in for DigitalOcean Spaces (no packages, no real Spaces) ----
async function withFakeSpaces(fn, { status = 200, extra = {} } = {}) {
  const puts = [];
  const s3 = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      puts.push({ method: req.method, url: decodeURIComponent(req.url.split("?")[0]), headers: req.headers, bytes: Buffer.concat(chunks).length });
      res.statusCode = status;
      if (status !== 200) { res.setHeader("content-type", "application/xml"); return res.end("<Error><Code>AccessDenied</Code><Message>denied</Message></Error>"); }
      res.setHeader("etag", '"fake"');
      res.end();
    });
  });
  await new Promise((r) => s3.listen(0, "127.0.0.1", r));
  const env = { SPACES_KEY: "spaces-test-key", SPACES_SECRET: "spaces-test-secret", SPACES_BUCKET: "testbucket", SPACES_REGION: "blr1", SPACES_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, SPACES_PUBLIC_URL: "https://testbucket.blr1.digitaloceanspaces.com", ...copyOnEnv, ...extra };
  try { return await withEnv(env, () => fn(puts)); } finally { await new Promise((r) => s3.close(r)); }
}

test("preview repair uploads to Spaces: key, type, public-read, https URL saved, separate from generated videos", async () => {
  previewMode = "mp4";
  previewCalls.length = 0;
  try {
    await withFakeSpaces(async (puts) => {
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["boxer"] }).expect(200);
        assert.deepEqual([r.body.created.length, r.body.previews_copied, r.body.previews_failed], [1, 1, 0]);
        assert.equal(puts.length, 1);
        const put = puts[0];
        assert.equal(put.method, "PUT");
        assert.ok(put.url.endsWith(`/templates/video/sports_boxer-${MP4_SIZE}.mp4`), put.url);
        assert.ok(!put.url.includes("/videos/"), "previews are kept apart from users' generated videos");
        assert.equal(put.headers["content-type"], "video/mp4");
        assert.equal(put.headers["x-amz-acl"], "public-read");
        assert.match(put.headers["cache-control"], /max-age=31536000/);
        assert.ok(put.bytes >= MP4_SIZE, "the whole file was sent");
        assert.ok(!JSON.stringify(put.headers).includes("spaces-test-secret"), "the secret itself is never sent");
        const t = await Template.findOne({ slug: "sports_boxer" }).lean();
        assert.equal(t.preview_url, `https://testbucket.blr1.digitaloceanspaces.com/templates/video/sports_boxer-${MP4_SIZE}.mp4`);
        assert.equal(t.preview_copy, t.preview_url);
        assert.ok(!fs.existsSync(PREVIEW_DIR), "nothing is written locally when Spaces is on");
        // the app gets the https URL untouched
        await Template.updateOne({ slug: "sports_boxer" }, { $set: { active: true } });
        const list = (await request(app).get("/api/video/templates?category=sports").expect(200)).body.data;
        assert.equal(list.find((x) => x.id === "sports_boxer").preview_url, t.preview_url);
        // the admin's list shows the planned URL before apply, and the same one after
        await Template.updateOne({ slug: "sports_boxer" }, { $set: { preview_url: "", preview_copy: undefined } });
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        const row = dry.body.previews.find((p) => p.slug === "sports_boxer");
        assert.deepEqual([row.status, row.new_url], ["will_copy", t.preview_url]);
        assert.equal(puts.length, 1, "a dry run uploads nothing");
        const ap = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        assert.equal(ap.body.previews.find((p) => p.slug === "sports_boxer").new_url, t.preview_url);
        assert.equal(puts.length, 2);
      });
    });
    await withFakeSpaces(async (puts) => { // own prefix from the settings
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["dance_1"] }).expect(200);
        assert.ok(puts[0].url.endsWith(`/mytrend-previews/dance_dance_1-${MP4_SIZE}.mp4`), puts[0].url);
        assert.equal((await Template.findOne({ slug: "dance_dance_1" }).lean()).preview_url, `https://testbucket.blr1.digitaloceanspaces.com/mytrend-previews/dance_dance_1-${MP4_SIZE}.mp4`);
      });
    }, { extra: { SPACES_PREVIEW_PREFIX: "mytrend-previews" } });
  } finally { previewMode = "off"; }
});

test("preview repair: when Spaces refuses the upload nothing is saved, no http link is used, the key stays out of the answer, and it is retried", async () => {
  previewMode = "mp4";
  try {
    await withFakeSpaces(async (puts) => {
      await tplScenario("fixture", MAIN_CATS, async (Template) => {
        const auth = await adminAuth();
        const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ ids: ["boxer"] }).expect(200);
        assert.deepEqual([r.body.created.length, r.body.previews_copied, r.body.previews_failed], [1, 0, 1]);
        assert.equal(r.body.preview_failures[0].reason, "upload to our storage failed");
        assert.equal(puts.length, 3, "retried twice");
        const t = await Template.findOne({ slug: "sports_boxer" }).lean();
        assert.equal(t.preview_url, "");
        const shown = JSON.stringify(r.body);
        assert.ok(!shown.includes("spaces-test") && !shown.includes("AccessDenied") && !shown.includes(fakeUrl));
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        assert.equal(dry.body.previews.find((p) => p.slug === "sports_boxer").status, "will_copy");
        const ap = await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        const row = ap.body.previews.find((p) => p.slug === "sports_boxer");
        assert.deepEqual([row.status, row.detail], ["failed", "upload to our storage failed; the current value is kept"]);
        assert.equal((await Template.findOne({ slug: "sports_boxer" }).lean()).preview_url, "");
      });
    }, { status: 403 });
  } finally { previewMode = "off"; }
});

test("preview repair: the admin page lists old URL, new URL and status, and Apply is only possible after a check", async () => {
  const js = (await request(app).get("/admin/admin.js").expect(200)).text;
  assert.match(js, /Previews: review before applying/);
  assert.match(js, /Old URL/);
  assert.match(js, /New URL/);
  assert.match(js, /disabled: !\(mtSync && !mtSync\.applied\)/);
  assert.ok(!/mtk_[A-Za-z0-9]{8}_/.test(js));
});

test("gap fix: the admin preview player only fetches Mytrend preview links, for a logged-in admin", async () => {
  previewMode = "mp4";
  try {
    const good = `${fakeUrl}/v1/templates/boxer/preview`;
    await request(app).get("/admin/api/video/preview").query({ url: good }).expect(401);
    const auth = await adminAuth();
    const ok = await request(app).get("/admin/api/video/preview").query({ url: good }).set(auth).expect(200);
    assert.match(ok.headers["content-type"], /video\/mp4/);
    assert.equal(ok.body.subarray(4, 8).toString(), "ftyp");
    const calls = previewCalls.length;
    for (const bad of ["http://127.0.0.1:9/v1/templates/x/preview", `${fakeUrl}/v1/categories?section=main`, `${fakeUrl}/v1/templates/x/preview?k=1`, `${fakeUrl}/v1/templates/../generate/preview`, "file:///etc/passwd", "nonsense", ""]) {
      await request(app).get("/admin/api/video/preview").query({ url: bad }).set(auth).expect(400);
    }
    assert.equal(previewCalls.length, calls, "nothing outside Mytrend previews is fetched");
    previewMode = "fail";
    await request(app).get("/admin/api/video/preview").query({ url: good }).set(auth).expect(502);
    const js = (await request(app).get("/admin/admin.js").expect(200)).text;
    assert.match(js, /\/admin\/api\/video\/preview\?url=/);
    assert.ok(!/mtk_[A-Za-z0-9]{8}_/.test(js));
  } finally { previewMode = "off"; }
});


// ======================= Category sync: helloween, uncategorized and 18+ =======================

const WIDE_CATS = ["dance", "festival", "general", "helloween", "sports"];
const wideScenario = (fn) => tplScenario("wide", WIDE_CATS, async (Template) => { mytrendMode = "wide"; return fn(Template); });

test("category sync: helloween is a normal main category and is imported; uncategorized and 18+ entries never are; only section=main is read", async () => {
  await wideScenario(async (Template) => {
    const auth = await adminAuth();
    mytrendCalls.length = 0;
    const pv = await request(app).get("/admin/api/video/categories/preview").set(auth).expect(200);
    assert.deepEqual(pv.body.items.map((i) => i.id).sort(), ["dance", "festival", "general", "helloween", "sports"], "helloween is listed");
    assert.deepEqual(pv.body.excluded_private.sort(), ["romance_kissing", "uncategorized"], "18+ and the uncategorized test entry are held back");
    assert.equal(pv.body.items.find((i) => i.id === "helloween").status, "exists", "helloween already has its local category, so templates can be mapped to it");
    assert.ok(mytrendMainOnly(), "only /v1/categories?section=main is ever requested (never the private section)");
    const Category = (await import("../src/models/Category.js")).default;
    const held = { slug: { $in: ["romance_kissing", "uncategorized"] } };
    const heldBefore = await Category.countDocuments(held);
    const imp = await request(app).post("/admin/api/video/categories/import").set(auth).send({}).expect(200);
    assert.ok(!imp.body.created.some((c) => held.slug.$in.includes(c.slug)));
    assert.equal(await Category.countDocuments(held), heldBefore, "no 18+ or uncategorized category was created");
    // asking for an 18+ / excluded id by name does not get it in either
    const named = await request(app).post("/admin/api/video/categories/import").set(auth).send({ ids: ["romance_kissing", "uncategorized"] }).expect(200);
    assert.deepEqual(named.body.created, []);
    assert.deepEqual(named.body.not_found.sort(), ["romance_kissing", "uncategorized"]);
  });
});

test("category sync: templates of helloween are fetched and mapped; ugtuhgyu, romance_kissing and uncategorized templates are never imported or activated", async () => {
  await wideScenario(async (Template) => {
    const auth = await adminAuth();
    await Template.deleteMany({ slug: { $in: ["uncategorized_ugtuhgyu", "general_ugtuhgyu", "romance_kissing_rk_love"] } });
    const pv = await request(app).get("/admin/api/video/templates/preview").set(auth).expect(200);
    const ids = pv.body.items.map((i) => `${i.category}/${i.id}`).sort();
    assert.ok(ids.includes("helloween/helloween") && ids.includes("helloween/helloween_world") && ids.includes("festival/new_year") && ids.includes("general/btrbgbf") && ids.includes("dance/dance_1"));
    assert.ok(!ids.some((i) => /ugtuhgyu|rk_|uncategorized|romance/.test(i)), "no test, uncategorized or 18+ template is listed");
    assert.ok(pv.body.excluded_private.includes("ugtuhgyu"), "the test template is reported as held back");
    assert.ok(mytrendTplCalls.every((c) => !/romance_kissing|uncategorized/.test(c.url)), "their template lists are not even requested");
    // import with activate=true: helloween comes in active, nothing else is created
    const r = await request(app).post("/admin/api/video/templates/import").set(auth).send({ activate: true }).expect(200);
    assert.ok(r.body.created.some((c) => c.slug === "helloween_helloween" && c.category === "helloween" && c.active === true));
    assert.equal(await Template.countDocuments({ slug: { $in: ["uncategorized_ugtuhgyu", "general_ugtuhgyu", "romance_kissing_rk_love"] } }), 0);
    const h = await Template.findOne({ slug: "helloween_helloween" }).lean();
    assert.deepEqual([h.category, h.feature, h.options, h.min_people], ["helloween", "video_api", { category: "helloween", template: "helloween" }, 1]);
    // the exclusion list is a setting: emptying it lets the entry through, so nothing is silently hardcoded
    await withEnv({ VIDEO_EXCLUDE_TEMPLATES: "" }, async () => {
      const again = await request(app).get("/admin/api/video/templates/preview?category=general").set(auth).expect(200);
      assert.ok(again.body.items.some((i) => i.id === "ugtuhgyu"));
    });
    // even a direct call for a private category does not reach Mytrend
    const { fetchCategoryTemplates } = await import("../src/video/client.js");
    const calls = mytrendTplCalls.length;
    assert.deepEqual((await fetchCategoryTemplates("romance_kissing")).templates, []);
    assert.deepEqual((await fetchCategoryTemplates("uncategorized")).templates, []);
    assert.equal(mytrendTplCalls.length, calls);
  });
});

test("category sync: with a wide key, existing helloween templates get their https preview, 18+ ones stay untouched", async () => {
  await withEnv(copyOnEnv, async () => {
    previewMode = "mp4";
    try {
      await wideScenario(async (Template) => {
        const auth = await adminAuth();
        const mk = (slug, category, template, preview_url) => ({ slug, name: slug, category, feature: "video_api", cost_coins: 20, active: true, preview_url, options: { category, template } });
        const slugs = ["helloween_helloween", "helloween_helloween_world", "romance_kissing_rk_love", "festival_new_year"];
        await Template.deleteMany({ slug: { $in: slugs } });
        await Template.create([mk(slugs[0], "helloween", "helloween", ""), mk(slugs[1], "helloween", "helloween_world", ""), mk(slugs[2], "romance_kissing", "rk_love", `${fakeUrl}/v1/templates/rk_love/preview`), mk(slugs[3], "festival", "new_year", "")]);
        previewCalls.length = 0;
        const dry = await request(app).post("/admin/api/video/templates/sync").set(auth).send({}).expect(200);
        const st = Object.fromEntries(dry.body.previews.map((p) => [p.slug, p.status]));
        assert.deepEqual([st.helloween_helloween, st.helloween_helloween_world, st.festival_new_year], ["will_copy", "will_copy", "will_copy"]);
        assert.equal(st.romance_kissing_rk_love, "not_on_mytrend");
        await request(app).post("/admin/api/video/templates/sync").set(auth).send({ apply: true }).expect(200);
        const after = Object.fromEntries((await Template.find({ slug: { $in: slugs } }).lean()).map((t) => [t.slug, t]));
        assert.match(after.helloween_helloween.preview_url, /^\/videos\/previews\/helloween_helloween-\d+\.mp4$/);
        assert.match(after.helloween_helloween_world.preview_url, /^\/videos\/previews\/helloween_helloween_world-\d+\.mp4$/);
        assert.equal(after.romance_kissing_rk_love.preview_url, `${fakeUrl}/v1/templates/rk_love/preview`, "an 18+ template is left exactly as it was");
        assert.ok(slugs.every((s) => after[s].active === true), "nothing is switched off or deleted");
        assert.ok(!previewCalls.some((c) => c.id === "rk_love"), "the 18+ preview is never downloaded");
      });
    } finally {
      previewMode = "off";
      fs.rmSync(PREVIEW_DIR, { recursive: true, force: true });
      await (await TemplateModel()).deleteMany({ slug: { $in: ["helloween_helloween", "helloween_helloween_world", "romance_kissing_rk_love", "festival_new_year"] } });
    }
  });
});

test("category sync: the connection test warns when an 18+ category is visible and names helloween when it is missing", async () => {
  mytrendMode = "wide";
  try {
    const auth = await adminAuth();
    const wide = (await request(app).get("/admin/api/video/test").set(auth).expect(200)).body;
    assert.equal(wide.private_scope_warning, true);
    assert.ok(!wide.expected_missing.includes("helloween"));
    mytrendMode = "ok";
    const narrow = (await request(app).get("/admin/api/video/test").set(auth).expect(200)).body;
    assert.equal(narrow.private_scope_warning, false);
  } finally { mytrendMode = "ok"; }
});

test("rewarded ads: AdMob SSV callback pays coins once, honours the admin settings and the daily limit", async () => {
  const { setKeysForTests } = await import("../src/ads/ssv.js");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  setKeysForTests([["4242", publicKey.export({ type: "spki", format: "pem" })]]);
  const signed = (device, tx, { tamper = false } = {}) => {
    const content = `ad_network=5450213213286189855&ad_unit=123&reward_amount=1&reward_item=coins&timestamp=1700000000000&transaction_id=${tx}&user_id=${device}`;
    const sig = crypto.sign("sha256", Buffer.from(content), privateKey).toString("base64url");
    return `/api/ads/reward?${tamper ? content.replace("reward_amount=1", "reward_amount=999") : content}&signature=${sig}&key_id=4242`;
  };
  const balance = async (d) => (await request(app).post("/api/register-device").send({ device_id: d }).expect(200)).body.tokens;
  const login = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${login.body.token}` };

  const d = dev("ad");
  const start = await balance(d);

  // defaults: 10 coins; a wrong signature, a tampered query and an unsigned call pay nothing
  assert.equal((await request(app).get(signed(d, "tx-aaaa01", { tamper: true }))).status, 400);
  assert.equal((await request(app).get("/api/ads/reward?user_id=" + d + "&transaction_id=tx-aaaa01").expect(400)).body.error.code, "INVALID_SIGNATURE");
  assert.equal(await balance(d), start);

  const ok = await request(app).get(signed(d, "tx-aaaa01")).expect(200);
  assert.deepEqual([ok.body.rewarded, ok.body.coins], [true, 10]);
  assert.equal(await balance(d), start + 10);
  // the same ad reported twice (AdMob retry) pays once
  assert.equal((await request(app).get(signed(d, "tx-aaaa01")).expect(200)).body.reason, "duplicate");
  assert.equal(await balance(d), start + 10);
  // unknown device: nothing is created or paid
  assert.equal((await request(app).get(signed("ghost-device", "tx-ghost1")).expect(200)).body.reason, "unknown_device");

  // the admin changes the offer: 7 coins, 2 ads a day
  await request(app).put("/admin/api/rewards/settings").set(auth).send({ coins_per_reward: 0 }).expect(400);
  await request(app).put("/admin/api/rewards/settings").set(auth).send({ daily_limit: "x" }).expect(400);
  const saved = await request(app).put("/admin/api/rewards/settings").set(auth).send({ coins_per_reward: 7, daily_limit: 2, enabled: true }).expect(200);
  assert.deepEqual([saved.body.data.coins_per_reward, saved.body.data.daily_limit], [7, 2]);
  try {
    const e = dev("ad");
    const b0 = await balance(e);
    assert.equal((await request(app).get(signed(e, "tx-bbbb01")).expect(200)).body.coins, 7);
    assert.equal((await request(app).get(signed(e, "tx-bbbb02")).expect(200)).body.rewarded, true);
    assert.equal((await request(app).get(signed(e, "tx-bbbb03")).expect(200)).body.reason, "daily_limit");
    assert.equal(await balance(e), b0 + 14);
    const cfg = await request(app).get("/api/ads/reward-config?device_id=" + e).expect(200);
    assert.deepEqual([cfg.body.coins_per_reward, cfg.body.daily_limit, cfg.body.used_today, cfg.body.remaining_today], [7, 2, 2, 0]);

    // switched off: nothing is paid
    await request(app).put("/admin/api/rewards/settings").set(auth).send({ enabled: false }).expect(200);
    assert.equal((await request(app).get(signed(d, "tx-cccc01")).expect(200)).body.reason, "disabled");
    assert.equal((await request(app).get("/api/ads/reward-config").expect(200)).body.enabled, false);
  } finally {
    await request(app).put("/admin/api/rewards/settings").set(auth).send({ coins_per_reward: 10, daily_limit: 5, enabled: true }).expect(200);
  }

  // paid rewards show in the dashboard history (and in the device's coin history)
  const hist = await request(app).get("/admin/api/rewards/history").set(auth).expect(200);
  assert.ok(hist.body.data.some((t) => t.device_id === d && t.amount === 10 && t.status === "applied"));
  await request(app).get("/admin/api/rewards/settings").expect(401);
});

// ---- app coin update: POST /api/v1/wallet/coins ----
const wallet = (body, headers = {}) => {
  const r = request(app).post("/api/v1/wallet/coins").set(headers);
  return r.send(body);
};
const WK = { "X-API-Key": "wallet-test-key" };

test("wallet coins: off without WALLET_API_KEY, 401 with a wrong key", async () => {
  const id = dev("wal");
  await balanceOf(id);
  delete process.env.WALLET_API_KEY;
  assert.equal((await wallet({ user_id: id, coins: 5 }, WK)).status, 503);
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key" });
  assert.equal((await wallet({ user_id: id, coins: 5 })).status, 401);
  assert.equal((await wallet({ user_id: id, coins: 5 }, { "X-API-Key": "nope" })).status, 401);
  assert.equal(await balanceOf(id), 25);
});

test("wallet coins: adds to an existing device, answers success + tokens, shows in admin history", async () => {
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key" });
  const id = dev("wal");
  await balanceOf(id);
  const r = await wallet({ user_id: id, coins: 40 }, WK).expect(200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.tokens, 65);
  assert.equal(await balanceOf(id), 65);
  const { default: Tx } = await import("../src/models/CoinTransaction.js");
  const row = await Tx.findOne({ device_id: id }).lean();
  assert.equal(row.status, "applied");
  assert.equal(row.amount, 40);
  assert.equal(row.balance_after, 65);
});

test("wallet coins: unknown device is 404 and is not created; bad input is 400", async () => {
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key" });
  const r = await wallet({ user_id: "never-registered-1", coins: 5 }, WK);
  assert.equal(r.status, 404);
  assert.equal(r.body.code, "DEVICE_NOT_FOUND");
  const { default: Usage } = await import("../src/models/Usage.js");
  assert.equal(await Usage.exists({ device_id: "never-registered-1" }), null);
  const id = dev("wal");
  await balanceOf(id);
  for (const body of [{ coins: 5 }, { user_id: "bad id!", coins: 5 }, { user_id: id }, { user_id: id, coins: 0 }, { user_id: id, coins: -5 }, { user_id: id, coins: 1.5 }, { user_id: id, coins: "10" }, { user_id: id, coins: 101 }]) {
    assert.equal((await wallet(body, WK)).status, 400, JSON.stringify(body));
  }
  assert.equal(await balanceOf(id), 25);
});

test("wallet coins: same Idempotency-Key adds once; different body with the same key is 409", async () => {
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key" });
  const id = dev("wal");
  await balanceOf(id);
  const h = { ...WK, "Idempotency-Key": "retry-key-0001" };
  assert.equal((await wallet({ user_id: id, coins: 10 }, h).expect(200)).body.tokens, 35);
  const again = await wallet({ user_id: id, coins: 10 }, h).expect(200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.tokens, 35);
  assert.equal((await wallet({ user_id: id, coins: 20 }, h)).status, 409);
  assert.equal(await balanceOf(id), 35);
  assert.equal((await wallet({ user_id: id, coins: 10 }, { ...WK, "Idempotency-Key": "x" })).status, 400);
});

test("wallet coins: per-device daily cap, also for parallel requests", async () => {
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key", WALLET_MAX_PER_DAY: "150" });
  try {
    const id = dev("wal");
    await balanceOf(id);
    await wallet({ user_id: id, coins: 100 }, WK).expect(200);
    const over = await wallet({ user_id: id, coins: 60 }, WK);
    assert.equal(over.status, 429);
    assert.equal(over.body.code, "DAILY_LIMIT");
    assert.equal(await balanceOf(id), 125);
    await wallet({ user_id: id, coins: 50 }, WK).expect(200); // exactly the cap
    assert.equal(await balanceOf(id), 175);
    const id2 = dev("wal");
    await balanceOf(id2);
    const rs = await Promise.all([1, 2, 3, 4].map(() => wallet({ user_id: id2, coins: 100 }, WK)));
    const ok = rs.filter((r) => r.status === 200).length;
    assert.ok(ok <= 1, `at most one 100-coin grant fits in 150, got ${ok}`);
    assert.equal(await balanceOf(id2), 25 + ok * 100);
  } finally {
    delete process.env.WALLET_MAX_PER_DAY;
  }
});

test("wallet coins: WALLET_MAX_PER_REQUEST=0 and WALLET_MAX_PER_DAY=0 mean no limit", async () => {
  Object.assign(process.env, { WALLET_API_KEY: "wallet-test-key", WALLET_MAX_PER_REQUEST: "0", WALLET_MAX_PER_DAY: "0" });
  try {
    const id = dev("wal");
    await balanceOf(id);
    assert.equal((await wallet({ user_id: id, coins: 5000 }, WK).expect(200)).body.tokens, 5025);
    assert.equal((await wallet({ user_id: id, coins: 90000 }, WK).expect(200)).body.tokens, 95025);
    assert.equal((await wallet({ user_id: id, coins: 0 }, WK)).status, 400); // still must be 1 or more
  } finally {
    delete process.env.WALLET_MAX_PER_REQUEST;
    delete process.env.WALLET_MAX_PER_DAY;
  }
});

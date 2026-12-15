import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";

// PNG signature + padding: passes the magic-byte check.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

let fake, fakeUrl, mongod, app;
const received = []; // what the fake AILab got: { path, apiKey, fields, files }
let failNext = false;
const videoCalls = [];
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
  assert.equal(feats.body.data.length, 11);
  assert.equal(feats.body.data.find((f) => f.id === "ai_face_swap").name, "AI Face Swap");
  assert.equal(feats.body.data.find((f) => f.id === "ai_face_swap").num_inputs, 2);

  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "old_you", name: "Old You", tagline: "At 70", category: "ai_tools", feature: "ai_future_you", cost_coins: 7, options: { age: 70 } }).expect(201);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "bad", name: "x", category: "nope", feature: "ai_future_you", cost_coins: 1 }).expect(400);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "bad2", name: "x", category: "ai_tools", feature: "ai_future_you", cost_coins: 1, options: { age: 200 } }).expect(400);
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "old_you", name: "dup", category: "ai_tools", feature: "ai_enhancement", cost_coins: 1 }).expect(409);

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
  const vid = await request(app).post("/api/video/templates/clip_dance/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(vid.body.video, "https://cdn.video/out.mp4");

  // the old shared route still serves both
  await request(app).post("/api/templates/ai_enhancement/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  const oldV = await request(app).post("/api/templates/clip_dance/generate").field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.ok(oldV.body.video);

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

test("video API template: remote category preset, photo sent, polled, video URL returned", async () => {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  const auth = { Authorization: `Bearer ${body.token}` };
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "bad_vid", name: "x", category: "ai_tools", feature: "video_api", cost_coins: 1 }).expect(400); // needs remote category
  await request(app).post("/admin/api/templates").set(auth)
    .send({ id: "dance_one", name: "Dance", category: "ai_tools", feature: "video_api", cost_coins: 20, options: { category: "dance", template: "t1" } }).expect(201);
  videoCalls.length = 0;
  const res = await request(app).post(gen("dance_one")).field("device_id", dev()).attach("image", PNG, "p.png").expect(200);
  assert.equal(res.body.video, "https://cdn.video/out.mp4");
  assert.equal(res.body.image, undefined);
  assert.equal(res.body.tokens, 5); // 25 welcome - 20
  assert.match(videoCalls[0].url, /^\/v1\/categories\/dance\/generate\?template=t1$/);
  assert.equal(videoCalls[0].key, "mtk_test_secret");
  await request(app).delete("/admin/api/templates/dance_one").set(auth).expect(200);
});

test("admin: import the video platform catalog (idempotent) and list it in the app", async () => {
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

async function adminAuth() {
  const { body } = await request(app).post("/admin/api/login").send({ password: "secret-pw" }).expect(200);
  return { Authorization: `Bearer ${body.token}` };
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

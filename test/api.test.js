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


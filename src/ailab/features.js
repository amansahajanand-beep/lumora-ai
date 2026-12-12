import { ApiError } from "../errors.js";
import { runVideo } from "../video/client.js";

const text = (value) => (typeof value === "string" ? value.trim() : "");

const oneOf = (raw, name, allowed, fallback, parse = (v) => v) => {
  const value = text(raw);
  if (value === "") return fallback;
  const parsed = parse(value);
  if (!allowed.includes(parsed)) throw new ApiError(400, `${name} must be one of: ${allowed.join(", ")}`);
  return parsed;
};

const photo = (maxMB, formats = ["jpeg", "png"]) => ({ maxMB, formats });

/**
 * One entry per AILab feature. `id` is the template id in data/*.json.
 *  files    - multipart fields the client sends. `upstream` is the AILab field name.
 *  options  - validates the extra form fields and returns what is forwarded to AILab.
 *  name/description/params - shown in the admin dashboard (params = presettable form fields).
 * Templates (name, category, price, preset options, preview) are NOT here: they live in the database
 * and are managed from /admin. Only a new AILab API needs an entry here.
 * These three endpoints answer synchronously (no task_id). Result is `data.image_url` or
 * base64 in `result.image`; an async task_id is still handled by the controller.
 *
 * To add an AILab API: append an entry here, restart, then create templates for it in /admin.
 */
export const FEATURES = [
  {
    // Lumora "Change Background" (AI Tools): cut the subject out; the app places the new scene.
    id: "change_background",
    name: "Universal Background Removal",
    description: "Cuts the subject out (transparent PNG). Use for Change Background style templates.",
    params: [{ name: "return_form", label: "Output", type: "select", options: ["mask", "whiteBK", "crop"], hint: "empty = transparent PNG" }],
    providerPath: "/api/cutout/general/universal-background-removal",
    // AILab: <= 3 MB, JPEG/JPG/BMP/WEBP/PNG, 32..1999 px.
    files: [{ field: "image", upstream: "image", required: true, ...photo(3, ["jpeg", "png", "webp"]) }],
    options: (body) => ({
      // default (unset): 4-channel transparent PNG
      return_form: oneOf(body.return_form, "return_form", ["mask", "whiteBK", "crop"], undefined),
    }),
  },
  {
    // Lumora "AI Future You": see yourself at any age / other gender.
    id: "ai_future_you",
    name: "Age & Gender Swap",
    description: "Changes age or gender of a face. Preset the age/gender for a fixed template, or leave empty so the user chooses.",
    params: [
      { name: "action_type", label: "Action", type: "select", options: ["V2_AGE", "V2_GENDER", "TO_KID", "TO_OLD", "TO_FEMALE", "TO_MALE"], hint: "default V2_AGE" },
      { name: "age", label: "Age (V2_AGE)", type: "number", min: 1, max: 85 },
      { name: "gender", label: "Gender (V2_GENDER)", type: "select", options: ["male", "female"] },
      { name: "quality_control", label: "Quality control", type: "select", options: ["NONE", "LOW", "NORMAL", "HIGH"] },
    ],
    providerPath: "/api/portrait/effects/face-attribute-editing",
    // AILab: <= 4 MB, JPEG/JPG/PNG/BMP, 256..4095 px, face >= 64x64.
    files: [{ field: "image", upstream: "image", required: true, ...photo(4) }],
    options: (body) => {
      const action = oneOf(
        body.action_type, "action_type",
        ["TO_KID", "TO_OLD", "TO_FEMALE", "TO_MALE", "V2_AGE", "V2_GENDER"],
        "V2_AGE"
      );
      const fields = {
        action_type: action,
        quality_control: oneOf(body.quality_control, "quality_control", ["NONE", "LOW", "NORMAL", "HIGH"], undefined),
      };
      if (action === "V2_AGE") {
        // `age` is the friendly alias of `target`
        const raw = text(body.age) || text(body.target);
        const age = Number(raw);
        if (raw === "" || !Number.isInteger(age) || age < 1 || age > 85) {
          throw new ApiError(400, "age (target) is required for V2_AGE and must be an integer 1-85");
        }
        fields.target = age;
      } else if (action === "V2_GENDER") {
        const raw = text(body.gender).toLowerCase() || text(body.target);
        const target = { male: 0, female: 1, "0": 0, "1": 1 }[raw];
        if (target === undefined) throw new ApiError(400, "gender (target) is required for V2_GENDER: male|female (0|1)");
        fields.target = target;
      }
      return fields;
    },
  },
  {
    // Lumora "AI Enhancement": sharper, clearer photos.
    id: "ai_enhancement",
    name: "AI Face Enhancer",
    description: "Sharpens and restores faces (max 10 faces per photo).",
    params: [],
    providerPath: "/api/portrait/effects/enhance-face",
    // AILab: <= 3 MB, JPEG/JPG/PNG/BMP, 32..2047 px, a face >= 64x64 (max 10 faces processed).
    files: [{ field: "image", upstream: "image", required: true, ...photo(3) }],
    options: () => ({}),
  },
  {
    // External video API (photo + category in, video out). Uses VIDEO_API_BASE_URL / VIDEO_API_KEY.
    id: "video_api",
    name: "Video API (external)",
    description: "Sends the photo to the external video API and returns a video URL. Set the remote category (and optionally the remote template) as preset values.",
    params: [
      { name: "category", label: "Remote category id", type: "text", hint: "e.g. dance, action, romance" },
      { name: "template", label: "Remote template id", type: "text", hint: "optional; empty = the API default" },
    ],
    run: runVideo,
    files: [{ field: "image", upstream: "image", required: true, ...photo(10, ["jpeg", "png", "webp"]) }],
    options: (body) => {
      const category = text(body.category);
      if (!/^[a-z0-9_]{1,40}$/.test(category)) throw new ApiError(400, "category is required (a-z, 0-9, _; the video API category id)");
      const template = text(body.template);
      if (template && !/^[A-Za-z0-9_.-]{1,64}$/.test(template)) throw new ApiError(400, "template is invalid");
      return { category, ...(template ? { template } : {}) };
    },
  },
];

export const featureById = (id) => FEATURES.find((f) => f.id === id);

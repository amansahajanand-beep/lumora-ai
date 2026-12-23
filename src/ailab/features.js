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

const CARTOON_TYPES = ["jpcartoon","anime","retro_anime_90s","shoujo_manga","black_white_manga","korean_webtoon","hkcartoon","hongkong","amcartoon","comic","classic_cartoon","tccartoon","ukiyoe_cartoon","animation3d","3d_cartoon","3d","3d_game","pixar","pixar_plus","handdrawn","sketch","pencil_drawing_2","colored_pencil","watercolor","gouache","oil_painting","pastel_drawing","ink_wash","claborate","paper_cut","fashion_illustration","concept_art","flat_vector","sticker_cartoon","low_poly","pixel_art","clay_animation","felt_doll","western","angel","demon","avatar","cyberpunk","steampunk","noir_comic","bopu_cartoon","crayon_childlike","artstyle","famous"];
const ANIME_EFFECTS = ["3d_fairytale","ancient_chinese","anime_genz","apocalyptic_comic","clay_cartoon","colored_pencil","colorful_cartoon","cyberpunk_anime","dark_fantasy","dunhuang_comic","elegant_chinese","elf_fantasy","epic_battle_comic","fairy_tale_princess","fashion_illustration","fantasy_anime","felt_cartoon","fresh_illustration","future_technology","gongbi_comic","graffiti_comic","idol_anime","ink_comic","ink_line_art","korean_webtoon","low_poly_cartoon","magical_girl","mecha_anime","noir_comic","oil_paint_comic","paper_cut_cartoon","paper_cut_comic","pastel_comic","pixel_art","pop_art","retro_anime_90s","retro_comic","romantic_webtoon","rubber_hose","seinen_manga","shojo_manga","shonen_manga","space_opera","sports_manga","steampunk_comic","sticker_cartoon","storybook","superhero_comic","vampire_comic","watercolor_anime","wuxia_comic","xianxia_anime","zombie_comic"];
const PAINTING_OPTIONS = ["cartoon","pencil","color_pencil","warm","wave","lavender","mononoke","scream","gothic"];

const HAIR_STYLES = ["BuzzCut","UnderCut","Pompadour","SlickBack","CurlyShag","WavyShag","FauxHawk","Spiky","CombOver","HighTightFade","ManBun","Afro","LowFade","UndercutLongHair","TwoBlockHaircut","TexturedFringe","BluntBowlCut","LongWavyCurtainBangs","MessyTousled","MediumLengthWavy","CornrowBraids","LongHairTiedUp","Middle-parted","ShortPixieWithShavedSides","ShortNeatBob","DoubleBun","Updo","Spiked","bowlCut","Chignon","PixieCut","SlickedBack","LongCurly","CurlyBob","StackedCurlsInShortBob","SidePartCombOverHairstyleWithHighFade","WavyFrenchBobVibesfrom1920","BobCut","ShortTwintails","ShortCurlyPixie","LongStraight","LongWavy","FishtailBraid","TwinBraids","Ponytail","Dreadlocks","Cornrows","ShoulderLengthHair","LooseCurlyAfro","LongTwintails","LongHimeCut","BoxBraids","female_hairstyle_0013","female_hairstyle_0018","female_hairstyle_00020","female_hairstyle_0008","female_hairstyle_0049","female_hairstyle_0007","female_hairstyle_0003","female_hairstyle_0041","female_hairstyle_0021","female_hairstyle_0011","female_hairstyle_0005","female_hairstyle_0047","female_hairstyle_0014","female_hairstyle_0009","female_hairstyle_0054","female_hairstyle_0015","female_hairstyle_0004","female_hairstyle_0012","female_hairstyle_0050","female_hairstyle_0032","female_hairstyle_0066","female_hairstyle_0022","female_hairstyle_0027","Executive_Pixie","Elegant_Wavy_Crop","Elegant_Volumized_Bob","Elegant_Soft_Curl","Elegant_Smooth_Bob","Elegant_Side_Wave","Elegant_Side_Flow","Edgy_Textured_Pixie","Curved_Chic_Bob","ClassicWavyBob","female_hairstyle_0010","Chic_Wavy_Pixie","Chic_Tapered_Bob","female_hairstyle_0006","female_hairstyle_0001","Airy_Short_Curls","male_hairstyle_0006","WavyMiddlePart","Wolf_Crop","Chestnut","ChoppyBangs","male_hairstyle_0005","Comma_Hair","male_hairstyle_0014","male_hairstyle_0011","male_hairstyle_0009","male_hairstyle_0001","male_hairstyle_0037","FluffyMiddlePart","FreshSide-Parted","Korean_Wavy_Crop","male_hairstyle_0012","male_hairstyle_0010","ManGreased","male_hairstyle_0004","male_hairstyle_0007","male_hairstyle_0002","male_hairstyle_0016","male_hairstyle_0008","Natural_Middle_Part","Natural_Side-Part","Side-Part_Crop","Side-Parted_Textured","male_hairstyle_0003","male_hairstyle_0015","male_hairstyle_0013"];
const HAIR_COLORS = ["blonde","platinumBlonde","brown","lightBrown","blue","lightBlue","purple","lightPurple","pink","black","white","grey","silver","red","orange","green","gradient","multicolored","darkBlue","burgundy","darkGreen"];

const required = (value, message) => {
  if (value === undefined) throw new ApiError(400, message);
  return value;
};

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
    // Lumora "AI Cartoon": photo to cartoon / anime / comic / 3D / sketch (Cartoon Yourself).
    id: "ai_cartoon",
    name: "Cartoon Yourself",
    description: "Turns a portrait into a cartoon, anime, comic, 3D, pixar or sketch. Preset the style in the template (one template per style).",
    params: [{ name: "type", label: "Style", type: "select", options: CARTOON_TYPES, hint: "required, e.g. anime, 3d_cartoon, comic, sketch" }],
    providerPath: "/api/portrait/effects/portrait-animation",
    // AILab: <= 5 MB, JPEG/JPG/PNG, < 4096x4096.
    files: [{ field: "image", upstream: "image", required: true, ...photo(5) }],
    options: (body) => ({
      task_type: "async",
      type: required(oneOf(body.type, "type", CARTOON_TYPES, undefined), "type (style) is required"),
    }),
  },
  {
    // Illustration styles: manga, webtoon, watercolor, storybook...
    id: "ai_anime",
    name: "AI Cartoon Generator",
    description: "Anime, manga and illustration styles (async). Preset the effect in the template.",
    params: [{ name: "effect", label: "Effect", type: "select", options: ANIME_EFFECTS, hint: "required" }],
    providerPath: "/api/image/effects/ai-anime-generator",
    // AILab: <= 5 MB, JPEG/JPG/PNG, < 4096x4096.
    files: [{ field: "image", upstream: "image", required: true, ...photo(5) }],
    options: (body) => ({
      effect: required(oneOf(body.effect, "effect", ANIME_EFFECTS, undefined), "effect is required"),
    }),
  },
  {
    // Photo Effects (Retro / Creative / Cartoon): painting and pencil styles.
    id: "photo_to_painting",
    name: "Photo to Painting",
    description: "Painting, pencil and filter styles (instant). Preset the style in the template.",
    params: [{ name: "option", label: "Style", type: "select", options: PAINTING_OPTIONS, hint: "required" }],
    providerPath: "/api/image/effects/image-style-conversion",
    // AILab: <= 8 MB, PNG/JPG/JPEG/BMP, 10..5000 px, aspect ratio within 4:1. Answers base64.
    files: [{ field: "image", upstream: "image", required: true, ...photo(8) }],
    options: (body) => ({
      option: required(oneOf(body.option, "option", PAINTING_OPTIONS, undefined), "option (style) is required"),
    }),
  },
  {
    // Photo Effects (Fashion / Creative / Celebration): face filters.
    id: "face_filter",
    name: "Face Filter",
    description: "Applies one of AILab's face filters. resource_type is the filter id (10001-10078); use one per template.",
    params: [
      { name: "resource_type", label: "Filter id (10001-10078)", type: "number", min: 10001, max: 10078 },
      { name: "strength", label: "Strength (0-1)", type: "number", min: 0, max: 1, hint: "default 0.8" },
    ],
    providerPath: "/api/portrait/effects/face-filter",
    // AILab: <= 5 MB, JPEG/JPG/PNG/BMP, < 4096x4096.
    files: [{ field: "image", upstream: "image", required: true, ...photo(5) }],
    options: (body) => {
      const id = Number(text(body.resource_type));
      if (!Number.isInteger(id) || id < 10001 || id > 10078) throw new ApiError(400, "resource_type must be an integer 10001-10078");
      const raw = text(body.strength);
      let strength;
      if (raw !== "") {
        strength = Number(raw);
        if (!Number.isFinite(strength) || strength < 0 || strength > 1) throw new ApiError(400, "strength must be between 0 and 1");
      }
      return { resource_type: id, strength };
    },
  },
  {
    // Photo Effects (Cartoon / Creative): rounded-square cartoon avatar.
    id: "square_face",
    name: "Square Face Cartoon",
    description: "Turns a portrait into a rounded-square cartoon avatar (async).",
    params: [],
    providerPath: "/api/portrait/effects/ai-square-face-filter",
    // AILab: <= 5 MB, JPEG/JPG/PNG, < 4096x4096.
    files: [{ field: "image", upstream: "image", required: true, ...photo(5) }],
    options: () => ({}),
  },
  {
    // AI Editor / Edit category: expand the picture beyond its borders.
    id: "image_extender",
    name: "AI Image Extender",
    description: "Expands the picture on any side (outpainting). Ratios are fractions of the image size, 0-1.",
    params: [
      { name: "top", label: "Top (0-1)", type: "number", min: 0, max: 1, hint: "default 0.1" },
      { name: "bottom", label: "Bottom (0-1)", type: "number", min: 0, max: 1 },
      { name: "left", label: "Left (0-1)", type: "number", min: 0, max: 1 },
      { name: "right", label: "Right (0-1)", type: "number", min: 0, max: 1 },
      { name: "custom_prompt", label: "Prompt (English, max 100 words)", type: "text" },
    ],
    providerPath: "/api/image/editing/ai-image-extender",
    // AILab: <= 5 MB, JPEG/JPG/PNG, 64..4095 px. Answers base64.
    files: [{ field: "image", upstream: "image", required: true, ...photo(5) }],
    options: (body) => {
      const out = {};
      for (const side of ["top", "bottom", "left", "right"]) {
        const raw = text(body[side]);
        if (raw === "") continue;
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new ApiError(400, side + " must be between 0 and 1");
        out[side] = v;
      }
      const prompt = text(body.custom_prompt);
      if (prompt) {
        if (prompt.split(/\s+/).length > 100) throw new ApiError(400, "custom_prompt must be 100 English words or fewer");
        out.custom_prompt = prompt;
      }
      return out;
    },
  },
  {
    // AILab "AI Face Swap": swaps the face between two photos (two uploads, async).
    id: "ai_face_swap",
    name: "AI Face Swap",
    description: "Swaps faces between two photos (async). The app sends two photos: image_target and image_template.",
    params: [],
    providerPath: "/api/portrait/editing/ai-face-swap",
    // AILab: both required, <= 5 MB each, JPEG/JPG/PNG, < 4096x4096.
    files: [
      { field: "image_target", upstream: "image_target", required: true, ...photo(5) },
      { field: "image_template", upstream: "image_template", required: true, ...photo(5) },
    ],
    options: () => ({}),
  },
  {
    // AILab "Hairstyle Changer Pro" (v2.0.0): try a hairstyle (and colour) on a portrait. Async (task_id), results in data.images[].
    id: "ai_hairstyle",
    name: "Hairstyle Changer Pro",
    description: "Changes the hairstyle and optionally the hair colour of a portrait (async). Preset the style in the template (one template per style), or leave empty so the app sends hair_style.",
    params: [
      { name: "hair_style", label: "Hairstyle", type: "select", options: HAIR_STYLES, hint: "required, e.g. BuzzCut, PixieCut, LongWavy" },
      { name: "color", label: "Hair colour", type: "select", options: HAIR_COLORS, hint: "empty = keep the original colour" },
    ],
    providerPath: "/api/portrait/effects/hairstyle-editor-pro",
    // AILab: <= 3 MB, JPEG/JPG/PNG, 200..1999 px, face >= 20% of the image, facing front (<= 45 degrees).
    files: [{ field: "image", upstream: "image", required: true, ...photo(3) }],
    options: (body) => ({
      task_type: "async",
      auto: 1,
      hair_style: required(oneOf(body.hair_style, "hair_style", HAIR_STYLES, undefined), "hair_style is required"),
      color: oneOf(body.color, "color", HAIR_COLORS, undefined),
    }),
  },
  {
    // External video API (photo + category in, video out). Uses VIDEO_API_BASE_URL / VIDEO_API_KEY.
    id: "video_api",
    kind: "video",
    name: "Video API (external)",
    description: "Sends the photo to the external video API and returns a video URL. Set the remote category (and optionally the remote template) as preset values.",
    params: [
      { name: "category", label: "Remote category id", type: "text", hint: "e.g. dance, action, romance" },
      { name: "template", label: "Remote template id", type: "text", hint: "optional; empty = the API default" },
    ],
    run: runVideo, // retired stub: video templates run as background tasks (src/video/tasks.js), not through this
    // Mytrend takes JPEG/PNG only. "image_2" is the second person of a two-person template (checked in src/video/tasks.js).
    files: [
      { field: "image", upstream: "image", required: true, ...photo(10, ["jpeg", "png"]) },
      { field: "image_2", upstream: "image_2", required: false, ...photo(10, ["jpeg", "png"]) },
    ],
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

/** "video" for templates that return a video (video_api), "image" for everything else. */
export const kindOf = (feature) => (feature?.kind === "video" ? "video" : "image");

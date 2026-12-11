# Lumora AI Backend

Same logic as `../ai-effects-backend` (Node 20 + Express 5, MongoDB for device tokens only, JSON catalog, `{success,image}` responses, charge-then-refund-on-failure, `MOCK_AI` mode), built for the **Lumora** app categories (`Lumora-categories2.pdf`).

## PDF categories -> AILab API

| Lumora section (PDF) | Item | AILab API | Status |
|---|---|---|---|
| AI Tools (SCR-036) | Change Background - "Swap the scene" | **Universal Background Removal** `/api/cutout/general/universal-background-removal` | done |
| AI Tools | AI Enhancement - "Sharper, clearer photos" | **AI Face Enhancer** `/api/portrait/effects/enhance-face` | done |
| AI Tools | AI Future You - "See yourself at any age" | **Age & Gender Swap** `/api/portrait/effects/face-attribute-editing` | done |
| AI Tools | AI Editor, AI Wedding, AI Fun Frank, AI Cartoon, Trending Prompt banner | other API (text/prompt edit, style generation) | later |
| Photo Tool styles (SCR-041) | Product Marketing, Zodiac Birthday, wedding/cartoon/fun-frank styles | other API | later |
| AI Collage (18 templates) | Art Studio ... Cozy Couple (2 photos) | other API (template/collage generation) | later |
| Photo Effects (SCR-009, 37 templates: Portrait, Fashion, Celebration, Cartoon, Creative, Collage, Business, Edit, Retro, Lifestyle) | | other API | later |
| Video Effects (SCR-008, 14 templates: Romantic, Dance, Cinematic, Transformation, Fun) | | video API (not AILab) | later |

Only the three tools in the AI Tools section map to the APIs available now; nothing else in the PDF can be served by them. "All / Trending / New" are filters, not categories, so they are not in the catalog yet (add a `tags` field to templates when more arrive).

The seed catalog is `data/lumora_ai_tools.json` (category `ai_tools`, 3 templates); afterwards manage everything in `/admin`.

## Run
```bash
cp .env.example .env     # AILAB_API_KEY, MONGODB_URI
npm install
npm start                # PORT 3003
npm test                 # fake AILab + in-memory MongoDB, no credits used
```
Try without AILab: `MOCK_AI=true MOCK_AI_FREE=true npm start`.

## Admin dashboard (add templates without code)
Open `http://localhost:3003/admin`, log in with `ADMIN_PASSWORD` (set it in `.env`; needs MongoDB). You can:
- create / edit / hide / delete **templates**: name, tagline, category, which **AILab API** it uses, coins, optional **preset values** (e.g. Age & Gender Swap with age = 70 gives an "Old You" template), preview image upload, sort order;
- create / edit / hide / delete **categories**.

Changes are live immediately, no restart. On the first start with an empty database the catalog is seeded from `data/lumora_ai_tools.json` (after that the database is the source of truth). Without MongoDB the JSON is served read-only and the dashboard is off.

The three AILab APIs (Universal Background Removal, AI Face Enhancer, Age & Gender Swap) are the *engines* in `src/ailab/features.js`. Only a brand-new AILab API needs a code entry there; after a restart it shows up in the dashboard's "AILab API" list.

## API
Catalog: `GET /api/categories`, `/api/categories/:id`, `/api/images?category=&page=&limit=`, `/api/images/:id`.
Tokens: `POST /api/register-device {device_id}` (welcome tokens once; alias `/api/check-free-limit`).

Generation: **one route for every template** - `POST /api/templates/:id/generate` (multipart/form-data: `device_id`, `image`, plus the template's `fields`). Each template in the catalog carries its own `endpoint`, `num_inputs`, `cost_coins` and `fields` (the extra form fields the app must still send; anything preset in the dashboard is not listed). Response: `{"success":true,"image":"<url>","tokens":N}`.

Extra fields per AILab API:

| API (engine id) | Fields | Limits (AILab) |
|---|---|---|
| Universal Background Removal (`change_background`) | `return_form`: `mask` / `whiteBK` / `crop` (default: transparent PNG) | <=3 MB, jpeg/png/webp, 32-1999 px |
| AI Face Enhancer (`ai_enhancement`) | - | <=3 MB, jpeg/png, 32-2047 px, face >= 64 px (max 10 faces) |
| Age & Gender Swap (`ai_future_you`) | `action_type` (default `V2_AGE`; `TO_KID`, `TO_OLD`, `TO_FEMALE`, `TO_MALE`, `V2_AGE`, `V2_GENDER`), `age` 1-85 (V2_AGE), `gender` male/female (V2_GENDER), `quality_control` | <=4 MB, jpeg/png, 256-4095 px, face >= 64 px |

Notes
- All three AILab endpoints are synchronous; Age & Gender Swap returns base64, so the backend saves it to `public/results/` (served at `/results/<id>`, deleted after 24 h) and returns that URL. AILab's own result URLs also expire after 24 h - the app should download the image.
- "Change Background" only removes the background (transparent PNG); the app composites the new scene. Server-side compositing can be added later.
- Errors and status codes work as in `ai-effects-backend` (400/402/404/413/415/422/429/502/504). The price is the template's `cost_coins`; tokens are charged first and refunded on any failure.
- AILab credit costs per call were not listed in the docs I read; set `cost_coins` after checking your AILab pricing.

## Adding things
- **New template / category**: `/admin`.
- **New AILab API**: add an entry (`id`, `name`, `providerPath`, `files`, `params`, `options`) to `src/ailab/features.js`, restart, then create templates for it in `/admin`.

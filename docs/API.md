# Lumora AI — App API

Written for: the developer of the mobile app that uses this backend.

Base URL: `https://lumoraai.triviawealth.com`  
All requests and responses are JSON unless noted. No API key is needed for the app endpoints; usage is metered by `device_id` (tokens). For other companies that call this backend with a key, see [API_V1.md](API_V1.md).

## Flow

1. First launch: `POST /api/register-device` with a stable `device_id` → the device gets the welcome tokens.
2. `GET /api/categories`, then `GET /api/images?category=<id>` → show templates (preview image, name, price).
3. The user picks a template and a photo → `POST /api/templates/{id}/generate`.
4. Show the returned `image` (or `video`) and the new token balance.

## Tokens

- `POST /api/register-device` — body `{ "device_id": "abc-123", "platform": "android", "app_version": "1.0.0" }` (`platform` and `app_version` optional).  
  `device_id`: 1–128 characters of `A-Z a-z 0-9 . _ : -`. Keep it stable per install.
  → `{ "success": true, "tokens": 50 }`. The welcome tokens are granted once per `device_id`; later calls only return the balance.
- `POST /api/check-free-limit` — same as `register-device`.

Each generation costs the template's `cost_coins`, charged before the work starts. **If the generation fails, the tokens are refunded** and the response carries the restored balance.

## Catalog

| Endpoint | Returns |
|---|---|
| `GET /api/categories` | `{ "data": [ { "id", "name", "subTitle", "imageCount" } ] }` — only categories that are active |
| `GET /api/categories/{id}` | one category |
| `GET /api/images?category={id}&page=1&limit=20` | `{ "data": [template], "pagination": { currentPage, limit, totalCount, totalPages, hasNextPage, hasPrevPage, nextPage, prevPage } }`. `limit` is 1–50. `category` is optional. |
| `GET /api/images/{id}` | `{ "data": template }` |

A template:

```json
{
  "id": "ai_future_you",
  "name": "Age & Gender Swap",
  "tagline": "See yourself at any age",
  "category": "ai_tools",
  "feature": "ai_future_you",
  "preview_url": "https://…/templates/ai_future_you.jpg",
  "cost_coins": 10,
  "gender": "all",
  "min_people": 1,
  "aspect_ratio": "9:16",
  "endpoint": "/api/templates/ai_future_you/generate",
  "num_inputs": 1,
  "fields": ["action_type", "age", "gender", "quality_control"]
}
```

- `feature` tells what the template produces. `video_api` templates return a **video**; all others return an image.
- `fields` are the extra form fields the app must send (the ones the template does not fix itself).
- `num_inputs` is the number of photos to collect (currently always 1).

## Generate

`POST /api/templates/{id}/generate` — `multipart/form-data`

| Part | Required | Meaning |
|---|---|---|
| `device_id` | yes | the registered device |
| `image` | yes | the photo, JPEG or PNG (WebP too for background removal and video). Max 3 MB for Change Background and AI Enhancement, 4 MB for Age & Gender Swap, 10 MB for video |
| fields from `fields` | per template | see below |

Extra fields by feature:

| `feature` | fields |
|---|---|
| `change_background` | `return_form` (optional): `mask`, `whiteBK` or `crop`; default is a transparent PNG |
| `ai_enhancement` | none |
| `ai_future_you` | `action_type`: `V2_AGE` (default), `V2_GENDER`, `TO_KID`, `TO_OLD`, `TO_FEMALE`, `TO_MALE`. `age` 1–85 (required for `V2_AGE`), `gender` `male`\|`female` (required for `V2_GENDER`), `quality_control` (optional): `NONE`, `LOW`, `NORMAL`, `HIGH` |
| `ai_cartoon` | `type` (style, e.g. `anime`, `3d_cartoon`, `comic`, `sketch`, `pixar`; usually preset by the template) |
| `ai_anime` | `effect` (e.g. `shojo_manga`, `pop_art`, `watercolor_anime`; usually preset by the template) |
| `photo_to_painting` | `option`: `cartoon`, `pencil`, `color_pencil`, `warm`, `wave`, `lavender`, `mononoke`, `scream`, `gothic` (usually preset) |
| `face_filter` | `resource_type` 10001–10078 (the filter; usually preset), `strength` 0–1 (optional, default 0.8) |
| `square_face` | none |
| `image_extender` | `top`, `bottom`, `left`, `right` 0–1 (optional, default 0.1), `custom_prompt` (optional, English, 100 words max) |
| `video_api` | none (the remote category and template are fixed by the template) |

The request stays open until the result is ready: seconds for images, **up to 10 minutes for video**. Set the app's HTTP timeout accordingly (at least 11 minutes for video templates).

Success for an image template:

```json
{ "success": true, "image": "https://…/result.png", "tokens": 40 }
```

Success for a video template:

```json
{ "success": true, "video": "https://…/result.mp4", "tokens": 30 }
```

Result files are kept for about 24 hours: download or save them in the app.

```bash
curl -X POST https://lumoraai.triviawealth.com/api/templates/ai_future_you/generate \
  -F device_id=abc-123 -F image=@photo.jpg -F age=70
```

## Errors

Catalog (GET) errors: `{ "error": { "code": "CATEGORY_NOT_FOUND", "message": "…" } }`  
Generate/token (POST) errors: `{ "success": false, "error": "message", "code": "CODE" }`

| HTTP | code | meaning |
|---|---|---|
| 400 | `DEVICE_ID_REQUIRED`, `DEVICE_ID_INVALID`, `IMAGE_REQUIRED`, `VALIDATION_ERROR` | missing or invalid input. A 400 costs no tokens |
| 402 | `INSUFFICIENT_TOKENS` | body also has `tokens` (balance) and `required` (price) |
| 404 | `TEMPLATE_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `IMAGE_NOT_FOUND` | unknown or inactive id |
| 413 / 415 | | photo too large / not a supported image |
| 422 | | the AI provider rejected the photo (for example no face found); the message says why. Tokens refunded |
| 429 | | rate limited |
| 502 / 504 | | the AI provider failed or timed out. Tokens refunded |
| 503 | `TOKENS_DISABLED` | the server has no database configured |

`GET /health` → `{ "status": "ok" }` (HTTP 503 when the database is unreachable).

## Managing templates (owner)

Everything is managed in the dashboard at `https://lumoraai.triviawealth.com/admin/` (login with the admin password). Changes are live immediately; no redeploy.

- **Categories / Templates:** create, edit, hide (`Active` off), delete. Each template picks a feature, a price in coins, and a preview image (uploaded to DigitalOcean Spaces, or paste a URL).
- **Video templates:** choose the feature "Video API (external)" and set the remote category/template ids, or click **Import from video platform** to create them all. **View video API JSON** shows the video platform's raw response.
- **API users:** create keys for companies that call the partner API ([API_V1.md](API_V1.md)).

# Lumora AI — App API

Written for: the developer of the mobile app that uses this backend.

Base URL: `https://lumoraai.triviawealth.com`  
All requests and responses are JSON unless noted. No API key is needed for the app endpoints; usage is metered by `device_id` (tokens). For other companies that call this backend with a key, see [API_V1.md](API_V1.md).

## Image and video: two separate APIs

Photo effects and video effects are different templates with different endpoints. Use the family that matches the screen:

| | Image templates (photo effects, AI tools) | Video templates (video effects) |
|---|---|---|
| Categories | `GET /api/image/categories` | `GET /api/video/categories` |
| Templates of a category | `GET /api/image/templates?category={id}` | `GET /api/video/templates?category={id}` |
| One template | `GET /api/image/templates/{id}` | `GET /api/video/templates/{id}` |
| Generate | `POST /api/image/templates/{id}/generate` | `POST /api/video/templates/{id}/generate` |
| Result | `{ "success": true, "image": "https://…" }` | `{ "success": true, "video": "https://…" }` |
| How long | seconds | up to 10 minutes (set the HTTP timeout to at least 11 minutes) |
| Provider | AILab | the video platform |

Every template also has a `type` (`"image"` or `"video"`) and an `endpoint` that is already the right generate path, so the app can simply POST to `endpoint`. Using the wrong family returns `404 WRONG_TEMPLATE_TYPE` and the message names the correct path.

The older shared routes (`/api/categories`, `/api/images`, `/api/templates/{id}/generate`) still work and cover both types, so existing app builds are not affected.

## Flow

1. First launch: `POST /api/register-device` with a stable `device_id` → the device gets the welcome tokens.
2. Image screens: `GET /api/image/categories`, then `GET /api/image/templates?category=<id>`.
   Video screens: `GET /api/video/categories`, then `GET /api/video/templates?category=<id>`.
   Show each template's preview image, name and price.
3. The user picks a template and a photo → `POST` to the template's `endpoint`.
4. Show the returned `image` or `video` and the new token balance.

## Tokens

- `POST /api/register-device` — body `{ "device_id": "abc-123", "platform": "android", "app_version": "1.0.0" }` (`platform` and `app_version` optional).  
  `device_id`: 1–128 characters of `A-Z a-z 0-9 . _ : -`. **Keep it the same across uninstall/reinstall** (Android: `Settings.Secure.ANDROID_ID`; iOS: a UUID saved in the Keychain), otherwise a reinstall looks like a new device to the server.
  → `{ "success": true, "tokens": 50 }`. The welcome tokens are granted once per `device_id`; later calls only return the balance.
  Anti-abuse: a network (IP) gets welcome tokens for at most a few new devices a day; further new devices still register and get `{ "success": true, "tokens": 0 }`. Too many new devices from one network in a minute → `429` `{ "success": false, "code": "RATE_LIMITED" }` (retry after a minute). Existing devices are never limited.
- `POST /api/check-free-limit` — same as `register-device`.

Each generation costs the template's `cost_coins`, charged before the work starts. **If the generation fails, the tokens are refunded** and the response carries the restored balance.

## Catalog

| Endpoint | Returns |
|---|---|
| `GET /api/image/categories`, `GET /api/video/categories` | `{ "data": [ { "id", "name", "subTitle", "imageCount" } ] }`: active categories that have at least one template of that type. `imageCount` is the number of templates of that type |
| `GET /api/image/categories/{id}`, `GET /api/video/categories/{id}` | one category |
| `GET /api/image/templates?category={id}&page=1&limit=20`, `GET /api/video/templates?…` | `{ "data": [template], "pagination": { currentPage, limit, totalCount, totalPages, hasNextPage, hasPrevPage, nextPage, prevPage } }`. `limit` is 1–50. `category` is optional. |
| `GET /api/image/templates/{id}`, `GET /api/video/templates/{id}` | `{ "data": template }` |
| `GET /api/categories`, `GET /api/images`, `GET /api/images/{id}` | the older shared versions: both types mixed together |

A template:

```json
{
  "id": "ai_future_you",
  "name": "Age & Gender Swap",
  "tagline": "See yourself at any age",
  "category": "ai_tools",
  "feature": "ai_future_you",
  "type": "image",
  "preview_url": "https://…/templates/ai_future_you.jpg",
  "cost_coins": 10,
  "gender": "all",
  "min_people": 1,
  "aspect_ratio": "9:16",
  "endpoint": "/api/image/templates/ai_future_you/generate",
  "num_inputs": 1,
  "fields": ["action_type", "age", "gender", "quality_control"]
}
```

- `type` is `"video"` for templates that return a video and `"image"` for all others. `feature` is the effect behind it.
- `fields` are the extra form fields the app must send (the ones the template does not fix itself).
- `num_inputs` is the number of photos to collect (currently always 1).
- Video templates also carry `duration_s`, `width`, `height` (seconds and pixels of the finished video, `null` if unknown) and `slot_labels` (names of the photo slots, e.g. `["Person on the left", "Person on the right"]`, `[]` for one-person templates). Image templates do not have these keys. Video `preview_url`s are https (our own copy); show them in a video player, not an image view.

## Generate

`POST /api/image/templates/{id}/generate` for an image template, `POST /api/video/templates/{id}/generate` for a video template (or just POST to the template's `endpoint`). Both take `multipart/form-data` with the same parts:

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
| `video_api` | consent and photos, see [Video generation](#video-generation-mytrend-templates) |

Image templates: the request stays open until the result is ready (seconds). **Video templates work differently**: the request returns at once with a `task_id` and you poll for the result, see [Video generation](#video-generation-mytrend-templates).

Success for an image template:

```json
{ "success": true, "image": "https://…/result.png", "tokens": 40 }
```

Image results are kept for about 24 hours: download or save them in the app. Generated **videos are kept permanently** on our storage.

```bash
# image
curl -X POST https://lumoraai.triviawealth.com/api/image/templates/ai_future_you/generate \
  -F device_id=abc-123 -F image=@photo.jpg -F age=70
# video: starts a background task (see Video generation)
curl -X POST https://lumoraai.triviawealth.com/api/video/templates/dance_dance_1/generate \
  -F device_id=abc-123 -F image=@photo.jpg -F age_confirmed=true -F rights_confirmed=true
```

## Video generation (Mytrend templates)

Video templates (`type: "video"`) are made by the Mytrend video service and run as **background tasks**. The app never talks to Mytrend and never sees its key or links.

### 1. Ask for consent, then start

Before sending a photo the app must have confirmed with the user, **for every person in the photo**, that the person is **18 or older** and **agrees to this video**. Send `true` only after a real confirmation; anything else is refused with `422`.

`POST /api/video/templates/{id}/generate` (`multipart/form-data`):

| Part | Required | Meaning |
|---|---|---|
| `device_id` | yes | the registered device |
| `image` | yes | photo 1: JPEG or PNG, up to 10 MB, 256–4096 px per side, one clear front-facing face |
| `age_confirmed` | yes | `true`: the person is 18 or older |
| `rights_confirmed` | yes | `true`: the person agrees to this video |
| `image_2`, `age_confirmed_2`, `rights_confirmed_2` | two-person templates only | photo 2 and its confirmations. Two-person templates have `min_people: 2`; the `tagline` says who is photo 1 and photo 2. The two photos must differ |
| `request_id` | recommended | 8–64 characters (`A-Z a-z 0-9 _ -`), new for every tap. Sending the same `request_id` again returns the same task and **never charges twice** |
| `wait` | no | `true` = old behaviour: hold the request until the video is ready (up to 10 minutes) and answer `{ success, video }` |

Answer `202` (or `200` with `"created": false` when the same `request_id` was used before):

```json
{ "success": true, "task_id": "0b9e…", "status": "processing", "progress": 0, "message": "Queued",
  "created": true, "cost": 20, "tokens": 30, "poll_url": "/api/video/tasks/0b9e…?device_id=abc-123" }
```

The coins are charged when the task starts and **refunded automatically** if it fails.

### 2. Poll for the result

`GET /api/video/tasks/{task_id}?device_id=abc-123` every **3–5 seconds**. Only the device that started a task can see it (`404 TASK_NOT_FOUND` otherwise). `GET /api/video/tasks?device_id=abc-123` lists the device's latest 20 tasks.

| `status` | You get |
|---|---|
| `queued`, `processing` | `progress` (0–100) and a `message` to show as it is |
| `completed` | `video`: the permanent URL of the finished video (keep using it; no need to copy it) |
| `failed` | `error: { code, category, message, can_retry }` and `refunded: true`. `category` `photo` = ask the user for another photo; `service` / `storage` / `timeout` = offer "try again later". To retry, start a new generation with a new `request_id` |

A video usually takes one to a few minutes. At most **2 videos per device** can run at once (`429 TOO_MANY_JOBS`).

### Video errors

Same body as the other generate errors (`{ "success": false, "error": "…", "code": "…" }`).

| HTTP | code | meaning |
|---|---|---|
| 400 | `IMAGE_REQUIRED`, `DEVICE_ID_*`, `VALIDATION_ERROR` | missing or invalid input |
| 402 | `INSUFFICIENT_TOKENS` | not enough coins (`tokens`, `required` in the body) |
| 404 | `TEMPLATE_NOT_FOUND`, `TEMPLATE_UNAVAILABLE`, `TASK_NOT_FOUND` | unknown / inactive template, template no longer offered, unknown task |
| 415 / 422 | `UNSUPPORTED_IMAGE`, `PHOTO_INVALID`, `SAME_PHOTO` | not JPEG/PNG, wrong size, or the two photos are identical |
| 422 | `AGE_NOT_CONFIRMED`, `CONSENT_NOT_CONFIRMED` | the confirmations are missing. Nothing is charged |
| 429 | `TOO_MANY_JOBS` | 2 videos are already running for this device |
| 502 / 503 | `SERVICE_UNAVAILABLE`, `VIDEO_NOT_CONFIGURED` | the video service is unavailable. Coins are refunded or never charged |

Photos are never stored: they are sent to the video service and the temporary file is deleted at once.

## Rewarded ads (watch an ad, get coins)

The admin dashboard (**Rewards** tab) sets the coins for one ad and the number of ads a device can earn in 24 hours.

- `GET /api/ads/reward-config?device_id=abc-123` → `{ "enabled": true, "coins_per_reward": 10, "daily_limit": 5, "used_today": 2, "remaining_today": 3 }`. Show "Watch an ad, get N coins" from this; hide the button when `enabled` is false or `remaining_today` is 0.
- App: show an AdMob **rewarded** ad with server-side verification options `userId = device_id`. After the ad, wait 2-3 seconds and read the balance with `POST /api/register-device` (the coins are added by the server, never by the app).
- `GET /api/ads/reward` is the AdMob SSV callback (called by Google, not by the app). Put `https://<host>/api/ads/reward` as the callback URL of the ad unit in AdMob. It checks Google's signature, pays once per `transaction_id`, and answers `{ "rewarded": true, "coins": 10 }` or `{ "rewarded": false, "reason": "duplicate | daily_limit | disabled | unknown_device" }`.
- Every reward is also written to the device's coin history (reason `Rewarded ad`).
- Defaults before the admin saves anything: `AD_REWARD_COINS` (10) and `AD_DAILY_LIMIT` (5) in `.env`.

## Errors

Catalog (GET) errors: `{ "error": { "code": "CATEGORY_NOT_FOUND", "message": "…" } }`  
Generate/token (POST) errors: `{ "success": false, "error": "message", "code": "CODE" }`

| HTTP | code | meaning |
|---|---|---|
| 400 | `DEVICE_ID_REQUIRED`, `DEVICE_ID_INVALID`, `IMAGE_REQUIRED`, `VALIDATION_ERROR` | missing or invalid input. A 400 costs no tokens |
| 402 | `INSUFFICIENT_TOKENS` | body also has `tokens` (balance) and `required` (price) |
| 404 | `TEMPLATE_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `IMAGE_NOT_FOUND`, `WRONG_TEMPLATE_TYPE` | unknown or inactive id, or an image template sent to the video API (or the other way round); the message names the right path |
| 413 / 415 | | photo too large / not a supported image |
| 422 | | the AI provider rejected the photo (for example no face found); the message says why. Tokens refunded |
| 429 | | rate limited |
| 502 / 504 | | the AI provider failed or timed out. Tokens refunded |
| 503 | `TOKENS_DISABLED` | the server has no database configured |

`GET /health` → `{ "status": "ok" }` (HTTP 503 when the database is unreachable).

## Managing templates (owner)

Everything is managed in the dashboard at `https://lumoraai.triviawealth.com/admin/` (login with the admin password). Changes are live immediately; no redeploy.

- **Categories / Templates:** create, edit, hide (`Active` off), delete. Each template picks a feature, a price in coins, and a preview image (uploaded to DigitalOcean Spaces, or paste a URL).
- **Video templates (Mytrend):** the **Mytrend** tab tests the connection, checks/applies template changes (sync) and lists video tasks (status, consent, coins, refunds). The **Categories** and **Templates** tabs have a Mytrend panel to preview and import main categories and templates. Imported templates start **inactive**: switch them on when ready. **View video API JSON** shows the raw response.
- **API users:** create keys for companies that call the partner API ([API_V1.md](API_V1.md)).
- **Coins:** find an app device by `device_id`, see its balance, add or remove coins with a reason. Every change is saved in a history (time, amount, balance before → after, reason, admin name). The balance can never go below 0.

### Admin coin API (needs the admin login: `Authorization: Bearer <token>` from `POST /admin/api/login {"password": "..."}`)

| Endpoint | Does |
|---|---|
| `GET /admin/api/devices?q=<start of device_id>&limit=50` | newest devices, or the ones whose id starts with `q` |
| `GET /admin/api/devices/{device_id}` | `{ data: device, history: [last 100 changes] }` |
| `GET /admin/api/coin-transactions?limit=50` | latest coin changes of all devices |
| `POST /admin/api/devices/{device_id}/coins` | body `{ "amount": 30, "reason": "complaint compensation", "by": "Piyush", "request_id": "<optional uuid>" }`; `amount` negative removes coins. → `{ "success": true, "tokens": 55, "transaction": {…} }` |

Errors: `400 VALIDATION_ERROR` (amount must be a whole number, not 0, at most ±100000; reason 3–200 characters), `400 INSUFFICIENT_BALANCE` (removing more than the balance), `404 DEVICE_NOT_FOUND` (devices are never created here), `409 DUPLICATE_REQUEST` (a `request_id` reused for a different change). Sending the same `request_id` again returns the first result with `"duplicate": true` and changes nothing.

## App coin update

`POST /api/v1/wallet/coins` with `X-API-Key`, body `{ "user_id": "<device_id>", "coins": 100 }`, optional `Idempotency-Key`. Full details: [APP_COIN_UPDATE.md](APP_COIN_UPDATE.md).

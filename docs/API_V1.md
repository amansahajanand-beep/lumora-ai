# Lumora AI — Partner API (v1)

For another platform's **backend**: photo + category in, AI image out. Works the same for every category, including ones added later: there is no separate API per category, the category is part of the URL.

    GET  /v1/categories                          which categories exist (and how many templates each has)
    GET  /v1/categories/{category}/templates     the templates of one category
    POST /v1/categories/{category}/generate      start a generation  (answers 202 + task_id)
    GET  /v1/generate/{task_id}                  poll for the result

Base URL: `https://lumoraai.triviawealth.com`

`GET /v1/categories` and `GET /v1/categories/{category}/templates` are public (no key, 60 requests/min per IP). Generating and polling carry one header: `X-API-Key: lumo_<id>_<secret>`. The owner issues the key in the admin page ("API users" tab). Keep it on your server: never in a browser, a phone app, git or a log.

## 1. Find the categories
`GET /v1/categories` → `{ "categories": [ { "id": "ai_tools", "name": "AI Tools", "count": 3 } ] }`.
Use the ids exactly as returned.

## 2. See the templates (optional)
`GET /v1/categories/ai_tools/templates` → `{ "templates": [ { "id", "name", "tagline", "preview_url", "cost_coins", "num_inputs", "fields", ... } ] }`.
`fields` lists the extra form fields that template still needs from you (for example `age`).

## 3. Start a generation
`POST /v1/categories/{category}/generate` — `multipart/form-data`:

| Part | Required | Meaning |
|---|---|---|
| `image` | yes | the photo (JPEG/PNG, 3–4 MB max depending on the template) |
| other text fields | per template | the names listed in the template's `fields`, e.g. `age=70` |

Query `?template=<template id>` picks a template of the category. Without it, the first template of the category is used.

```bash
curl -X POST "https://lumoraai.triviawealth.com/v1/categories/ai_tools/generate?template=ai_future_you" \
  -H "X-API-Key: $LUMORA_KEY" -F image=@photo.jpg -F age=70
```

Answer `202`:
```json
{ "task_id": "9f1c…", "status": "processing", "category": "ai_tools", "template": "ai_future_you", "cost": 10, "credits": 90 }
```
Input is validated right away (400/415 cost nothing). The template's coin cost is taken from your credits when the task starts and **refunded if the task fails**.

## 4. Get the result
`GET /v1/generate/{task_id}` every 2–3 seconds until `status` is not `processing` (usually under a minute):

```json
{ "task_id": "9f1c…", "status": "succeeded", "image": "https://…/result.png" }
{ "task_id": "9f1c…", "status": "failed", "error": { "code": "GENERATION_FAILED", "message": "…" } }
```
Result images are kept for about 24 hours: download and store what you need. Tasks are listed for 7 days. A key can only read its own tasks.

## Errors
Always `{ "error": { "code", "message" } }`.

| HTTP | code | meaning |
|---|---|---|
| 400 / 415 / 413 | — | missing/invalid field, not an image, file too large |
| 401 | `INVALID_API_KEY` | header missing or wrong |
| 402 | `INSUFFICIENT_CREDITS` | top up (`required` shows the cost) |
| 403 | `KEY_DISABLED` | the owner disabled the key |
| 404 | `CATEGORY_NOT_FOUND`, `TEMPLATE_NOT_FOUND`, `NO_TEMPLATES`, `TASK_NOT_FOUND` | |
| 429 | `RATE_LIMITED` | more than 120 requests per minute per key |

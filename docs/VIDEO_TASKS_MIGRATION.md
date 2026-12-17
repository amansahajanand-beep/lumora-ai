# Video tasks: database change and migration plan

## What changes

One **new** collection, `videotasks` (model `src/models/VideoTask.js`). No existing collection is altered, no field is added to `usages`, `templates` or `categories`, and no existing document is touched. AILab generation, coins and the app APIs keep using the same collections as before.

Indexes of `videotasks` (created at startup by `VideoTask.createIndexes()`, because production runs with `autoIndex` off):

| Index | Purpose |
|---|---|
| `task_id` (unique) | lookup by task |
| `device_id, createdAt` | a device's history / status |
| `status, updatedAt` | active tasks, reconcile |
| `upstream_task_id` (sparse) | recognise a repeated submit |
| `device_id, request_id` (unique, partial) | one charge per `request_id` |

Data kept per task: device id, template, status, coin amounts, the consent booleans with a timestamp, Mytrend's task id and our video URL. **Photos are never stored.** Tasks are kept (history, refund audit); delete old ones with a retention job if you need to.

## Template fields added later (video details and preview copies)

The `templates` collection gets 5 **optional** fields for Mytrend video templates: `duration_s`, `width`, `height`, `slot_labels` and `preview_copy` (internal). No migration script is needed: existing documents simply lack them, and AILab templates never get them.

- **Templates imported earlier** (their previews are empty or plain-http links) are repaired by **Mytrend tab, Check for changes, then Apply changes**.
  - *Check for changes* writes nothing. It lists every template that needs attention with its **old URL, new URL and status** (will be copied / Mytrend preview not reachable / not on Mytrend: cannot repair / Mytrend has no preview). Apply is only enabled after a check.
  - *Apply* copies the Mytrend preview to our storage and saves the https URL. It changes only an **empty preview or a plain-http Mytrend link**. A preview that already works (https, or one an admin uploaded) is never replaced. Names, prices, order, ids/options and active are not touched, and **nothing is deleted or switched off** unless the admin ticks "also switch off templates Mytrend no longer lists".
  - Templates Mytrend does not list (old imports from an unscoped key, and the private 18+ category) are only reported: they are never fetched or copied, so their empty previews cannot be repaired.
- **Where previews go:** DigitalOcean Spaces under `SPACES_PREVIEW_PREFIX` (default `<SPACES_PREFIX>/video`, i.e. `templates/video/`), named `<template>-<bytes>.mp4` (public-read, `video/mp4`). Users' generated videos stay under `SPACES_VIDEO_PREFIX`. Without Spaces the copy goes to `public/videos/previews/`.
- **While copying is on, a plain-http Mytrend link is never saved** (import or sync). If a copy fails (3 tries) the template keeps what it has (empty stays empty) and the failure is listed with a reason. Run Check/Apply again later. `VIDEO_COPY_PREVIEWS=0` switches copying off (the Mytrend link is then stored as before).
- Size: about 250 MB for the 26 Mytrend previews (8 to 15 MB each).
- Rollback: deploy the previous code; the extra fields are ignored. Copied preview files in Spaces can be deleted (the templates would then need a preview URL again).
- If `CDN_BASE_URL` is set and Spaces is not used, a local `/videos/previews/...` path is served from that CDN host, so use Spaces, or make the CDN serve `/videos/`.

## What the import reads and never imports

- Only `GET /v1/categories?section=main` is requested (never the private section, never the unfiltered list). Categories and templates are read live: `helloween`, `festival`, `dance`, `general` and any new main category are imported without code changes.
- Always held back (shown as "Excluded"): private / 18+ categories (`romance_kissing`, adult/nsfw ids, a non-main `section`, a private/adult flag, a minimum age of 18), templates that name adult content, and the entries listed in `VIDEO_EXCLUDE_CATEGORIES` (default `uncategorized`) and `VIDEO_EXCLUDE_TEMPLATES` (default `ugtuhgyu`).
- Their template lists are not even requested, and nothing is activated automatically: imports start inactive unless the admin ticks "Activate in the app".
- A key with a wide scope (one that can also see private categories) imports the same main categories as a narrow one. If `helloween` is not returned for a key, that key's scope does not include it: ask the provider.

## Before deploying (production)

1. Back up the production database: `mongodump --uri "$MONGODB_URI" --out backup-$(date +%F)` (store it off the server).
2. Deploy the code, set `VIDEO_API_BASE_URL` and `VIDEO_API_KEY` in the server's `.env` (never in git), apply the new `deploy/nginx.conf` (`client_max_body_size 25m`) and reload nginx.
3. Restart the app once (PM2). At startup it creates the indexes and reconciles tasks (nothing to reconcile on the first run).
4. In `/admin` → **Mytrend**: *Test connection*. Then import the categories and templates; they start inactive.
5. Switch on one template and make one test video before switching on the rest.

## Rollback

The change is additive. To roll back, deploy the previous code; the `videotasks` collection can stay (it is not read by old code) or be dropped. Coins are never changed by this migration itself.

## Coin safety

A task is charged once (`charged`), failed once, and refunded once: the refund is claimed atomically (`refunded`) and confirmed (`refund_done`). After a crash or restart, `reconcileTasks()` (run at startup and from the admin **Reconcile stuck tasks** button) resumes running videos, fails and refunds tasks that never reached Mytrend, and finishes a refund that was claimed but not completed.

# Coin update API (for the app developer)

The app tells the server to add coins to the user's device. The balance is read afterwards with `register-device`.

```
POST https://lumoraai.triviawealth.com/api/v1/wallet/coins
Headers:  X-API-Key: <key from the owner>
          Content-Type: application/json
          Idempotency-Key: <one new unique value per coin update, 8-64 chars [A-Za-z0-9._:-]>
Body:     { "user_id": "<device_id>", "coins": 100 }
```

Success (`200`): `{ "success": true, "tokens": 165 }`  (`tokens` = new balance).
Same `Idempotency-Key` sent again (retry): `200` with `"duplicate": true`, coins are NOT added twice.

| Field | Meaning |
|---|---|
| `user_id` | the device_id (ANDROID_ID), must have called `register-device` once |
| `coins` | whole number, 1 to 100 per request |

## Errors (`{ "success": false, "error": "...", "code": "..." }`)
| HTTP | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` / `DEVICE_ID_INVALID` / `COINS_TOO_MANY` | bad `user_id`, `coins` not a whole number 1..100, bad Idempotency-Key |
| 401 | `INVALID_API_KEY` | key missing or wrong |
| 404 | `DEVICE_NOT_FOUND` | device never registered (call `register-device` first) |
| 409 | `DUPLICATE_REQUEST` | same Idempotency-Key used with a different `coins`/`user_id` |
| 429 | `DAILY_LIMIT` | device already got 500 coins in the last 24 h |
| 429 | `RATE_LIMITED` | too many requests |
| 503 | `WALLET_DISABLED` | not enabled on the server |

## App behaviour
- Create the `Idempotency-Key` once per coin update and store it with the pending update. If the call fails or the app closes, send the SAME key again on the next launch. Use a new key only for a new update.
- After a successful update (or any time), `POST /api/register-device` with `{ "device_id": "..." }` returns the real balance.
- Never put the key in logs or screenshots.

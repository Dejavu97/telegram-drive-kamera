# ByAruna Telegram Photo Vault

Standalone storage service for the Kamera Tamu feature. This is a new implementation, informed by public Telegram cloud-drive projects and official Telegram API documentation; it does not copy third-party source code.

## Current state

The Cloudflare preview temporarily uses the official Telegram Bot API so upload behavior can be tried before a Telegram `api_id` is available. The preview database is separate from ByAruna Picks. It is not connected to production data. The Bot API path is capped at 20,000,000 bytes per photo and test events expire after one day. Do not use this temporary Bot API mode for real events: Telegram's hosted Bot API can only delete messages younger than 48 hours.

## Cloudflare preview

The Cloudflare entry point is `src/worker.mjs`; D1 schema is in `migrations/0001_initial.sql`. `wrangler.jsonc` targets the dedicated `byaruna-camera-vault-preview` Worker and D1 database. Do not change it to production resources until staging behavior and data retention have been reviewed.

### Temporary internal test mode

`CAMERA_RETENTION_DISABLED=true` is a temporary switch for an admin-created ByAruna internal test event. It prevents event expiry checks and skips both scheduled and manual automatic cleanup. The Wrangler config also removes the daily cron. Test photos remain in the private Telegram channel until an admin deletes them. Keep checkout closed and use only non-sensitive internal test photos. Bot API deletion is time-limited, so clear test photos from the private channel promptly and re-enable normal retention before accepting real events.

1. The preview's D1 database is already initialized. Apply migrations only when setting up a new database.
2. Prepare the bot token and channel ID using the instructions below. Do not paste secret values into chat or GitHub.
3. In Cloudflare Dashboard, open **Workers & Pages → byaruna-telegram-photo-vault-preview → Settings → Variables and Secrets**. Add `ADMIN_TOKEN`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_STORAGE_CHAT_ID` as **Secret** entries, then deploy the changes. `TELEGRAM_STORAGE_PROVIDER=bot-api` and the 20 MB cap are already in `wrangler.jsonc`.
4. Check `/health`. `telegram-bot-api-configured` means the bot token and channel ID are present; it does not prove the bot can post to that channel.

### Prepare Bot API secrets

Use a private broadcast channel owned by the dedicated storage account. Create a bot with [@BotFather](https://t.me/BotFather), add it to that channel as an administrator, and allow it to post and delete messages.

1. On a trusted computer with Node.js 22.13+, copy `.dev.vars.example` to `.env` (`Copy-Item .dev.vars.example .env` in PowerShell). Keep this file local; it is gitignored.
2. Put the token from @BotFather in the local `TELEGRAM_BOT_TOKEN` field. Generate a random value for `ADMIN_TOKEN` with `node --input-type=commonjs -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
3. Publish one temporary post in the private channel, then run `npm run list:bot-channels`. Copy the matching channel's ID (usually starts with `-100`) into `TELEGRAM_STORAGE_CHAT_ID` in `.env`. The helper only reads channel-post updates visible to your bot.
4. In Cloudflare, add `ADMIN_TOKEN`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_STORAGE_CHAT_ID` as Secret entries. The bot token is the Telegram credential; do not share it.

The official hosted Bot API allows sending files up to 50 MB, but downloading them is limited to 20 MB. Its `deleteMessage` method also only deletes messages less than 48 hours old. This preview deliberately caps uploads at 20,000,000 bytes and test-event retention at one day. See Telegram's [Bot API file limits](https://core.telegram.org/bots/api).

### Switch back to MTProto later

When Telegram allows creation of your own API app, generate an authorized user session as described under [Local setup](#local-setup). Keep the same private channel and its `TELEGRAM_STORAGE_CHAT_ID`; the Worker stores Bot API message and file identifiers together, and the MTProto reader extracts the message ID to keep earlier test photos reachable. Change `TELEGRAM_STORAGE_PROVIDER` to `mtproto`, restore `MAX_UPLOAD_BYTES` to `78643200`, add the MTProto secrets, then deploy. Keep the bot token until existing Bot API photos have been checked or deleted.

### Controlled upload smoke test

After the secrets are deployed, create a one-day test event using the admin token:

```sh
curl -X POST 'https://byaruna-telegram-photo-vault-preview.gameecr0001.workers.dev/v1/events' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{"ownerRef":"camera-vault-test","visibility":"private","retentionDays":1}'
```

Use the returned `uploadToken` to upload one non-sensitive JPEG:

```sh
curl -X POST 'https://byaruna-telegram-photo-vault-preview.gameecr0001.workers.dev/v1/upload/UPLOAD_TOKEN' \
  -F 'file=@./sample.jpg'
```

The response should be `201` with a photo ID. Check the returned gallery URL, then delete the test photo with `DELETE /v1/photos/PHOTO_ID` and the admin bearer token. Treat `uploadToken` and `galleryToken` as passwords; do not share the command output publicly.

The Worker uses D1 for event metadata, keeps Telegram as the original-photo store, and streams photo parts to/from MTProto to avoid buffering full images. The Telegram transport is explicitly WebSocket for Workers. The upload path and Telegram library compatibility still need an end-to-end staging check before real guest photos are accepted. Workers Free has a 10 ms CPU limit; use a Workers plan that allows enough CPU time for MTProto requests. The account/domain request-body limit must also remain above the configured 75 MiB upload limit.

The preview includes a daily Cron Trigger at 02:00 UTC (09:00 WIB) to delete expired Telegram photos and retry rows already marked for deletion. Each run handles at most 100 photos and 100 expired events; if more than 100 photos expire per day, deletion backlog can grow. Review this cap against actual event volume before production. The cron skips work until Telegram secrets are configured. Cloudflare executes Cron Triggers in UTC.

The preview API is intended for controlled testing. Public Worker URLs need authentication/rate limiting before real event use. Gallery and upload tokens are bearer secrets; private galleries are unlisted links, not account-based access control.

## Requirements

- Node.js 22.13 or later.
- A private Telegram storage channel and an authorized MTProto service session.
- Persistent host volume for SQLite metadata and encrypted session secret storage.
- HTTPS reverse proxy, rate limiting, backups, and monitoring before public use.

## Local setup

1. Copy `.env.example` to `.env` and generate a random `ADMIN_TOKEN` of at least 32 characters.
2. Leave all Telegram settings empty until a dedicated service account and private channel are prepared.
3. Install dependencies with `npm install`.
4. Run `npm run check`, then `npm start`.
5. Run `npm run setup:telegram` in a trusted local terminal after setting `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and a random `TELEGRAM_SESSION_KEY`. The command prompts for the service account login/2FA and prints an AES-256-GCM encrypted session. Save that output directly in the host secret manager as `TELEGRAM_SESSION`; never commit it or send it in chat.

The service binds to `127.0.0.1` by default. Put a trusted HTTPS proxy in front of it; do not expose the Node process directly to the Internet.

## Container deployment

1. Create a private `.env` from `.env.example`, with long random `ADMIN_TOKEN`, `TELEGRAM_SESSION_KEY`, and encrypted session value. Keep it outside Git.
2. Set `PUBLIC_ORIGIN` to the HTTPS service origin and choose final upload and retention quotas.
3. Run `docker compose up -d --build`. The Compose service exposes port 8787 only inside its network and persists SQLite under the named `kamera-data` volume.
4. Put a TLS reverse proxy in front. Do not log request paths for `/v1/upload/*` or `/v1/galleries/*`: their path tokens grant access to event media.
5. Schedule `POST /internal/cleanup` from a trusted scheduler at least daily, with the admin bearer token stored as a scheduler secret.
6. Back up `/data/camera.sqlite` using SQLite's backup API or while the service is stopped. Do not copy only the main SQLite file while WAL mode is active.

The container runs as non-root, is read-only except for `/data`, drops Linux capabilities, and has a health check. This is a deployment baseline, not a production sign-off; complete the launch gates below first.

## API sketch

- `GET /health` — reports whether the adapter is configured.
- `POST /v1/events` — admin-authenticated event setup; returns one-time upload/gallery bearer secrets.
- `POST /v1/upload/:token` — multipart field `file`; preserves accepted image bytes as uploaded.
- `GET /v1/galleries/:token` — returns metadata. Both visibility modes use a high-entropy capability URL in this foundation; public means intended for unrestricted link sharing, private means the link must be distributed only to the couple. A login-based private ACL is not implemented yet.
- `GET /v1/galleries/:token/photos/:photoId` — streams original bytes after SHA-256 verification.
- `DELETE /v1/photos/:photoId` — admin-authenticated physical and metadata deletion.

## Safety decisions

- Never commit `.env`, Telegram session strings, API hashes, OAuth tokens, or real photo files.
- Use a dedicated Telegram service account/channel, never the owner's personal Saved Messages.
- Bot API is not used because the official hosted Bot API has a 50 MB send limit and a 20 MB download limit. MTProto avoids that specific bot-download limitation, but carries session-security and operational risks.
- Enforce per-event photo and total-byte caps with `MAX_PHOTOS_PER_EVENT` (default 12) and `MAX_EVENT_BYTES` (default 1 GiB), plus a per-file cap with `MAX_UPLOAD_BYTES` (default 75 MiB). SQLite reservations prevent concurrent uploads from exceeding the event caps; stale reservations expire after 15 minutes.
- Use random, high-entropy event tokens; store only HMAC hashes in SQLite.
- Default retention is 90 days. `POST /internal/cleanup` runs bounded deletion and retries rows marked `deleting`; schedule it from a trusted internal cron after deployment.
- Gallery URLs are bearer secrets. Anyone possessing one can view the gallery; do not put names, phone numbers, or event details in URLs. “Private” means unlisted and accessible only to people given the secret link; it is not account-based access control.
- Uploads are rate-limited in-process by remote IP. Use a single server process behind a trusted proxy; add edge-level rate limits before horizontal scaling.
- `POST /v1/events/:eventId/close` closes uploads without deleting the gallery.
- `POST /v1/events/:eventId/rotate-gallery-link` revokes the old gallery link and returns a new secret link token.
- `POST /internal/cleanup` requires the admin bearer token and can be scheduled by a trusted internal cron. Deletion retries are bounded to 100 photos per invocation.
- Docker Compose persists SQLite data and handles SIGTERM/SIGINT by stopping HTTP requests, disconnecting Telegram, and closing the database.
- Telegram storage is not promised as durable archival storage or compliant backup. Maintain an independent restore/export plan before launch.

## Production launch gates

- Integrate couple/admin authentication and authorization with ByAruna.
- Verify the Telegram service account can write, read, and delete files in its private channel.
- Run staging end-to-end checks, including interrupted upload/retry and retention deletion.
- Configure edge-level rate limiting, request-path redaction, alerting, tested backups, and restore procedure.
- Prepare privacy notice, consent language, reporting/deletion process, and review Telegram data-retention implications.
- Confirm session secrets and service credentials are absent from logs, deployment artifacts, and Git history.

## References

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [Telegram Bot API self-hosted server](https://core.telegram.org/bots/features#using-a-local-bot-api-server)
- [Telegram MTProto file API](https://core.telegram.org/api/files)
- [TCloud](https://github.com/denilson-polonio/tcloud)
- [TGWebDrive](https://github.com/Sam8r/TGWebDrive)
- [TeleCollection](https://github.com/NeritonDias/telecollection) (its README marks the project early development)


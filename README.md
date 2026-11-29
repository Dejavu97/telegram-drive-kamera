# ByAruna Telegram Photo Vault

Standalone storage service for the Kamera Tamu feature. This is a new implementation, informed by public Telegram cloud-drive projects and official Telegram API documentation; it does not copy third-party source code.

## Current state

Early foundation only. No Telegram account, API credentials, hosting, or production data are connected. Telegram MTProto support is isolated in `src/telegram.mjs`.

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
5. Configure `TELEGRAM_SESSION` as an AES-256-GCM sealed GramJS StringSession; its key is `TELEGRAM_SESSION_KEY`.

The service binds to `127.0.0.1` by default. Put a trusted HTTPS proxy in front of it; do not expose the Node process directly to the Internet.

## API sketch

- `GET /health` — reports whether the adapter is configured.
- `POST /v1/events` — admin-authenticated event setup; returns one-time upload/gallery bearer secrets.
- `POST /v1/upload/:token` — multipart field `file`; preserves accepted image bytes as uploaded.
- `GET /v1/galleries/:token` — returns metadata; public visibility is readable by link, private visibility requires `X-Gallery-Access`.
- `GET /v1/galleries/:token/photos/:photoId` — streams original bytes after SHA-256 verification.
- `DELETE /v1/photos/:photoId` — admin-authenticated physical and metadata deletion.

## Safety decisions

- Never commit `.env`, Telegram session strings, API hashes, OAuth tokens, or real photo files.
- Use a dedicated Telegram service account/channel, never the owner's personal Saved Messages.
- Bot API is not used because the official hosted Bot API has a 50 MB send limit and a 20 MB download limit. MTProto avoids that specific bot-download limitation, but carries session-security and operational risks.
- Enforce event upload quotas at the caller and reverse proxy; this initial service accepts a configurable per-file cap only and is not ready for public exposure.
- Use random, high-entropy event tokens; store only HMAC hashes in SQLite.
- Default retention is 90 days. `POST /internal/cleanup` runs bounded deletion and retries rows marked `deleting`; schedule it from a trusted internal cron after deployment.
- Public galleries are opt-in and link-accessible; private galleries require a separate access check. Do not put names, phone numbers, or event details in public URLs.
- Telegram storage is not promised as durable archival storage or compliant backup. Maintain an independent restore/export plan before launch.

## References

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [Telegram Bot API self-hosted server](https://core.telegram.org/bots/features#using-a-local-bot-api-server)
- [Telegram MTProto file API](https://core.telegram.org/api/files)
- [TCloud](https://github.com/denilson-polonio/tcloud)
- [TGWebDrive](https://github.com/Sam8r/TGWebDrive)
- [TeleCollection](https://github.com/NeritonDias/telecollection) (its README marks the project early development)


import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { createD1Store } from './d1-store.mjs';
import { TelegramBotStorage, TelegramStorage } from './telegram.mjs';

const app = new Hono();
app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = String(c.env.CAMERA_CORS_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    c.header('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition');
    c.header('Access-Control-Max-Age', '600');
  }
  if (c.req.method === 'OPTIONS') return c.body(null, 204);
  return next();
});
const now = () => Date.now();
const retentionDisabled = (env) => env.CAMERA_RETENTION_DISABLED === 'true';
const eventExpired = (event, env) => !retentionDisabled(env) && event.expires_at <= now();
const token = () => randomBytes(32).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const tokenHash = (secret, value) => createHmac('sha256', secret).update(value).digest('hex');

function configured(env) {
  const provider = env.TELEGRAM_STORAGE_PROVIDER || 'mtproto';
  if (provider === 'bot-api') {
    const fields = [env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_STORAGE_CHAT_ID];
    const count = fields.filter(Boolean).length;
    if (count !== 0 && count !== fields.length) throw new Error('Telegram Bot API configuration is incomplete.');
    return count === fields.length ? {
      provider, botToken: env.TELEGRAM_BOT_TOKEN, storageChatId: env.TELEGRAM_STORAGE_CHAT_ID,
    } : null;
  }
  if (provider !== 'mtproto') throw new Error('Unsupported Telegram storage provider.');
  const fields = [env.TELEGRAM_API_ID, env.TELEGRAM_API_HASH, env.TELEGRAM_SESSION_KEY,
    env.TELEGRAM_SESSION, env.TELEGRAM_STORAGE_CHAT_ID];
  const count = fields.filter(Boolean).length;
  if (count !== 0 && count !== fields.length) throw new Error('Telegram configuration is incomplete.');
  return count === fields.length ? {
    provider,
    apiId: Number(env.TELEGRAM_API_ID), apiHash: env.TELEGRAM_API_HASH,
    sessionKey: env.TELEGRAM_SESSION_KEY, encryptedSession: env.TELEGRAM_SESSION,
    storageChatId: env.TELEGRAM_STORAGE_CHAT_ID, transport: 'websocket',
  } : null;
}

function createTelegramStorage(config) {
  return config.provider === 'bot-api' ? new TelegramBotStorage(config) : new TelegramStorage(config);
}

function adminOK(header, expected) {
  const supplied = header?.replace(/^Bearer\s+/i, '') ?? '';
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function safeFilename(value) {
  const name = value.normalize('NFKC').replace(/[\r\n\0/\\]/g, '_')
    .replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 150);
  return name && name !== '.' && name !== '..' ? name : 'guest-photo';
}

async function hashBlob(blob) {
  const hash = createHash('sha256');
  const reader = blob.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return hash.digest('hex');
}

async function validImage(file) {
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
  if (header.length >= 8 && header.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10') return 'image/png';
  if (header.length >= 12 && String.fromCharCode(...header.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...header.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (header.length >= 12 && String.fromCharCode(...header.slice(4, 8)) === 'ftyp' &&
      /hei[cf]|heic|mif1/.test(String.fromCharCode(...header.slice(8, 16)))) return 'image/heic';
  return null;
}

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  c.header('Cross-Origin-Resource-Policy', 'same-site');
  c.header('X-Frame-Options', 'DENY');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  await next();
});

app.use('*', async (c, next) => {
  if (!c.env.DB || (c.req.path !== '/health' && (!c.env.ADMIN_TOKEN || c.env.ADMIN_TOKEN.length < 32))) {
    return c.json({ error: 'service_not_configured' }, 503);
  }
  c.set('store', createD1Store(c.env.DB));
  return next();
});

app.get('/health', (c) => {
  const config = configured(c.env);
  return c.json({ ok: true, runtime: 'cloudflare-workers',
    storage: config ? `telegram-${config.provider}-configured` : 'telegram-not-configured',
    retention: retentionDisabled(c.env) ? 'disabled-internal-test' : 'enabled' });
});

app.post('/v1/events', async (c) => {
  if (!adminOK(c.req.header('Authorization'), c.env.ADMIN_TOKEN)) return c.json({ error: 'unauthorized' }, 401);
  const telegramConfig = configured(c.env);
  const maxRetentionDays = telegramConfig?.provider === 'bot-api' ? 1 : 365 * 5;
  const parsed = z.object({ ownerRef: z.string().min(1).max(128),
    visibility: z.enum(['private', 'public']).default('private'),
    retentionDays: z.number().int().min(1).max(maxRetentionDays).optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);
  const uploadToken = token();
  const galleryToken = token();
  const id = randomUUID();
  const createdAt = now();
  const retentionDays = telegramConfig?.provider === 'bot-api' ? 1 : Number(c.env.DEFAULT_RETENTION_DAYS || 90);
  const expiresAt = retentionDisabled(c.env) ? 8_640_000_000_000_000
    : createdAt + (parsed.data.retentionDays ?? retentionDays) * 86400_000;
  await c.get('store').createEvent({ id, ownerRef: parsed.data.ownerRef,
    visibility: parsed.data.visibility, uploadHash: tokenHash(c.env.ADMIN_TOKEN, uploadToken),
    galleryHash: tokenHash(c.env.ADMIN_TOKEN, galleryToken), expiresAt, now: createdAt });
  return c.json({ id, uploadToken, galleryToken, visibility: parsed.data.visibility, expiresAt }, 201);
});

app.post('/v1/upload/:token', async (c) => {
  const telegramConfig = configured(c.env);
  if (!telegramConfig) return c.json({ error: 'storage_not_configured' }, 503);
  const store = c.get('store');
  const uploadHash = tokenHash(c.env.ADMIN_TOKEN, c.req.param('token'));
  const event = await store.eventByUploadHash(uploadHash);
  if (!event || eventExpired(event, c.env) || event.closed_at) return c.json({ error: 'upload_link_expired' }, 410);
  const form = await c.req.formData();
  const file = form.get('file');
  const providerMax = telegramConfig.provider === 'bot-api' ? 20_000_000 : 75 * 1024 * 1024;
  const maxUploadBytes = Math.min(Number(c.env.MAX_UPLOAD_BYTES || providerMax), providerMax);
  if (!(file instanceof File) || file.size < 1 || file.size > maxUploadBytes) {
    return c.json({ error: 'invalid_file', maxBytes: maxUploadBytes }, 400);
  }
  const mimeType = await validImage(file);
  if (!mimeType) return c.json({ error: 'unsupported_or_invalid_image' }, 415);
  const photoId = randomUUID();
  await store.clearStaleReservations(now() - 15 * 60_000);
  const reservation = await store.reservePhoto({ id: photoId, eventId: event.id, byteSize: file.size, now: now(),
    maxPhotos: Number(c.env.MAX_PHOTOS_PER_EVENT || 12), maxBytes: Number(c.env.MAX_EVENT_BYTES || 1024 * 1024 * 1024) });
  if (reservation !== 'reserved') return c.json({ error: 'event_limit_reached' }, 409);

  const name = safeFilename(file.name || 'guest-photo');
  const digest = await hashBlob(file);
  const storage = createTelegramStorage(telegramConfig);
  let messageId;
  try {
    messageId = await storage.upload({ file, name, mimeType, eventId: event.id, photoId });
    await store.addPhoto({ id: photoId, eventId: event.id, messageId, name, mimeType,
      byteSize: file.size, sha256: digest, now: now(), expiresAt: event.expires_at });
  } catch (error) {
    await store.releaseReservation(photoId);
    if (messageId) await storage.delete(messageId).catch(() => {});
    console.error('camera upload failed', { name: error?.name });
    return c.json({ error: 'storage_upload_failed' }, 502);
  } finally {
    await storage.disconnect().catch(() => {});
  }
  return c.json({ id: photoId, byteSize: file.size, sha256: digest }, 201);
});

app.get('/v1/galleries/:token', async (c) => {
  const event = await c.get('store').eventByGalleryHash(tokenHash(c.env.ADMIN_TOKEN, c.req.param('token')));
  if (!event || eventExpired(event, c.env)) return c.json({ error: 'gallery_not_found' }, 404);
  const photos = await c.get('store').listPhotos(event.id);
  return c.json({ id: event.id, visibility: event.visibility, expiresAt: event.expires_at,
    photos: photos.map(({ id, original_name: name, mime_type: mimeType, byte_size: byteSize, created_at: createdAt }) => ({
      id, name, mimeType, byteSize, createdAt,
      url: `${new URL(c.req.url).origin}/v1/galleries/${encodeURIComponent(c.req.param('token'))}/photos/${encodeURIComponent(id)}`,
    })) });
});

app.get('/v1/galleries/:token/photos/:photoId', async (c) => {
  const telegramConfig = configured(c.env);
  if (!telegramConfig) return c.json({ error: 'storage_not_configured' }, 503);
  const store = c.get('store');
  const event = await store.eventByGalleryHash(tokenHash(c.env.ADMIN_TOKEN, c.req.param('token')));
  if (!event || eventExpired(event, c.env)) return c.json({ error: 'photo_not_found' }, 404);
  const photo = await store.photo(c.req.param('photoId'), event.id);
  if (!photo) return c.json({ error: 'photo_not_found' }, 404);
  const storage = createTelegramStorage(telegramConfig);
  try {
    const iterator = await storage.downloadChunks(photo.telegram_message_id);
    const digest = createHash('sha256');
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const part = await iterator.next();
          if (part.done) {
            if (digest.digest('hex') !== photo.sha256) throw new Error('Stored photo integrity check failed.');
            controller.close();
            await storage.disconnect();
            return;
          }
          digest.update(part.value);
          controller.enqueue(part.value);
        } catch (error) {
          controller.error(error);
          await storage.disconnect().catch(() => {});
        }
      },
      async cancel() {
        await iterator.return?.();
        await storage.disconnect().catch(() => {});
      },
    });
    c.header('Content-Type', photo.mime_type);
    c.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(photo.original_name)}`);
    c.header('Cache-Control', event.visibility === 'public' ? 'public, max-age=60' : 'private, no-store');
    c.header('Content-Length', String(photo.byte_size));
    return c.body(body);
  } catch {
    await storage.disconnect().catch(() => {});
    return c.json({ error: 'photo_unavailable' }, 502);
  }
});

app.delete('/v1/photos/:photoId', async (c) => {
  if (!adminOK(c.req.header('Authorization'), c.env.ADMIN_TOKEN)) return c.json({ error: 'unauthorized' }, 401);
  const store = c.get('store');
  const photo = await store.photoById(c.req.param('photoId'));
  if (!photo) return c.json({ error: 'photo_not_found' }, 404);
  const telegramConfig = configured(c.env);
  if (!telegramConfig) return c.json({ error: 'storage_not_configured' }, 503);
  const storage = createTelegramStorage(telegramConfig);
  try { await storage.delete(photo.telegram_message_id); }
  catch { return c.json({ error: 'storage_delete_failed' }, 502); }
  finally { await storage.disconnect().catch(() => {}); }
  await store.removePhoto(photo.id);
  return c.body(null, 204);
});

app.post('/v1/events/:eventId/close', async (c) => {
  if (!adminOK(c.req.header('Authorization'), c.env.ADMIN_TOKEN)) return c.json({ error: 'unauthorized' }, 401);
  const result = await c.get('store').closeEvent(now(), c.req.param('eventId'));
  if (!result.meta.changes) return c.json({ error: 'event_not_found_or_closed' }, 404);
  return c.json({ id: c.req.param('eventId'), closed: true });
});

app.post('/v1/events/:eventId/rotate-gallery-link', async (c) => {
  if (!adminOK(c.req.header('Authorization'), c.env.ADMIN_TOKEN)) return c.json({ error: 'unauthorized' }, 401);
  const event = await c.env.DB.prepare('SELECT id FROM events WHERE id = ?').bind(c.req.param('eventId')).first();
  if (!event) return c.json({ error: 'event_not_found' }, 404);
  const galleryToken = token();
  await c.get('store').rotateGalleryHash(tokenHash(c.env.ADMIN_TOKEN, galleryToken), event.id);
  return c.json({ id: event.id, galleryToken });
});

async function cleanupExpiredMedia(env) {
  if (retentionDisabled(env)) return { skipped: 'retention_disabled', deleted: 0, failed: 0, eventsVisited: 0 };
  const telegramConfig = configured(env);
  if (!telegramConfig) return { skipped: 'storage_not_configured', deleted: 0, failed: 0, eventsVisited: 0 };
  const store = createD1Store(env.DB);
  const storage = createTelegramStorage(telegramConfig);
  const limit = 100;
  let deleted = 0;
  let failed = 0;
  try {
    const retryable = await store.deletingPhotos(limit);
    const due = await store.expiredPhotos(now(), Math.max(0, limit - retryable.length));
    for (const photo of due) await store.markPhotoDeleting(photo.id);
    retryable.push(...due);
    const seen = new Set();
    for (const photo of retryable) {
      if (seen.has(photo.id)) continue;
      seen.add(photo.id);
      try {
        await storage.delete(photo.telegram_message_id);
        await store.removePhoto(photo.id);
        deleted += 1;
      } catch (error) {
        failed += 1;
        console.error('expired photo deletion failed', { photoId: photo.id, error: error?.name });
      }
    }
    const events = await store.expiredEvents(now(), limit);
    for (const event of events) {
      if (await store.eventPhotoCount(event.id) === 0) await store.removeEvent(event.id);
    }
    return { deleted, failed, eventsVisited: events.length };
  } finally {
    await storage.disconnect().catch(() => {});
  }
}

app.post('/internal/cleanup', async (c) => {
  if (!adminOK(c.req.header('Authorization'), c.env.ADMIN_TOKEN)) return c.json({ error: 'unauthorized' }, 401);
  const result = await cleanupExpiredMedia(c.env);
  if (result.skipped) return c.json(result);
  return c.json(result);
});

app.notFound((c) => c.json({ error: 'not_found' }, 404));

export default {
  fetch: (request, env, executionCtx) => app.fetch(request, env, executionCtx),
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanupExpiredMedia(env).then((result) => {
      console.log(JSON.stringify({ message: 'camera media cleanup complete', cron: controller.cron, ...result }));
    }).catch((error) => {
      console.error(JSON.stringify({ message: 'camera media cleanup failed', error: error?.name }));
    }));
  },
};

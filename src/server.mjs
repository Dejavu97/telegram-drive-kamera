import { createHash, randomBytes, randomUUID, timingSafeEqual, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { loadConfig } from './config.mjs';
import { createStore } from './store.mjs';
import { TelegramStorage } from './telegram.mjs';
import { createCleanupRunner } from './cleanup.mjs';

const config = loadConfig();
const store = createStore(config.databaseUrl);
const storage = new TelegramStorage(config.telegram);
const cleanupExpired = createCleanupRunner(store, storage);
const app = new Hono();
const now = () => Date.now();
const tokenHash = (token) => createHmac('sha256', config.adminToken).update(token).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const requestWindows = new Map();
const rateLimits = new Map([
  ['/v1/upload/', { limit: 12, windowMs: 60_000 }],
  ['/v1/galleries/', { limit: 120, windowMs: 60_000 }],
]);
const bearerOK = (header) => {
  const supplied = header?.replace(/^Bearer\s+/i, '') ?? '';
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(config.adminToken).digest();
  return timingSafeEqual(a, b);
};

function detectImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp' && /hei[cf]|heic|mif1/.test(bytes.toString('ascii', 8, 16))) return 'image/heic';
  return null;
}

function safeFilename(value) {
  const name = value.normalize('NFKC').replace(/[\r\n\0/\\]/g, '_').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 150);
  return name && name !== '.' && name !== '..' ? name : 'guest-photo';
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

app.use('/v1/*', async (c, next) => {
  const rule = [...rateLimits].find(([prefix]) => c.req.path.startsWith(prefix))?.[1];
  if (!rule) return next();
  const address = c.env?.incoming?.socket?.remoteAddress ?? 'unknown';
  const key = `${address}:${c.req.path.split('/').slice(1, 3).join('/')}`;
  const time = now();
  const current = requestWindows.get(key);
  if (!current || current.resetAt <= time) requestWindows.set(key, { count: 1, resetAt: time + rule.windowMs });
  else if (current.count >= rule.limit) {
    c.header('Retry-After', String(Math.ceil((current.resetAt - time) / 1000)));
    return c.json({ error: 'rate_limited' }, 429);
  } else current.count += 1;
  if (requestWindows.size > 10_000) {
    for (const [entry, value] of requestWindows) if (value.resetAt <= time) requestWindows.delete(entry);
  }
  return next();
});

app.get('/health', (c) => c.json({ ok: true, storage: config.telegram ? 'telegram-mtproto-configured' : 'telegram-not-configured' }));

app.post('/v1/events', async (c) => {
  if (!bearerOK(c.req.header('Authorization'))) return c.json({ error: 'unauthorized' }, 401);
  const schema = z.object({ ownerRef: z.string().min(1).max(128), visibility: z.enum(['private', 'public']).default('private'), retentionDays: z.number().int().min(1).max(365 * 5).optional() });
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);
  const uploadToken = randomToken();
  const galleryToken = randomToken();
  const id = randomUUID();
  const createdAt = now();
  const expiresAt = createdAt + (parsed.data.retentionDays ?? config.defaultRetentionDays) * 86400_000;
  store.createEvent.run({ id, ownerRef: parsed.data.ownerRef, visibility: parsed.data.visibility,
    uploadHash: tokenHash(uploadToken), galleryHash: tokenHash(galleryToken), expiresAt, now: createdAt });
  return c.json({ id, uploadToken, galleryToken, visibility: parsed.data.visibility, expiresAt }, 201);
});

app.post('/v1/upload/:token', bodyLimit({ maxSize: config.maxUploadBytes + 1024 * 1024, onError: (c) => c.json({ error: 'file_too_large', maxBytes: config.maxUploadBytes }, 413) }), async (c) => {
  if (!config.telegram) return c.json({ error: 'storage_not_configured' }, 503);
  const event = store.eventByUploadHash(tokenHash(c.req.param('token')));
  if (!event || event.expires_at <= now() || event.closed_at) return c.json({ error: 'upload_link_expired' }, 410);
  const form = await c.req.formData();
  const file = form.get('file');
  if (!(file instanceof File) || file.size < 1 || file.size > config.maxUploadBytes) return c.json({ error: 'invalid_file' }, 400);
  const bytes = Buffer.from(await file.arrayBuffer());
  const mimeType = detectImageMime(bytes);
  if (!mimeType) return c.json({ error: 'unsupported_or_invalid_image' }, 415);
  const photoId = randomUUID();
  const usage = store.db.transaction(() => {
    store.clearStaleReservations.run(now() - 15 * 60_000);
    const latest = store.eventByUploadHash(tokenHash(c.req.param('token')));
    if (!latest || latest.expires_at <= now() || latest.closed_at) return 'closed';
    if (store.photoCount.get(event.id).total >= config.maxPhotosPerEvent) return 'photo_limit';
    const totalBytes = store.photoBytes.get(event.id).total + store.eventReservedBytes.get(event.id).total;
    if (totalBytes + bytes.length > config.maxEventBytes) return 'byte_limit';
    store.reservePhoto.run({ id: photoId, eventId: event.id, byteSize: bytes.length, now: now() });
    return 'reserved';
  })();
  if (usage === 'closed') return c.json({ error: 'upload_link_expired' }, 410);
  if (usage === 'photo_limit') return c.json({ error: 'event_photo_limit_reached', maxPhotos: config.maxPhotosPerEvent }, 409);
  if (usage === 'byte_limit') return c.json({ error: 'event_storage_limit_reached', maxBytes: config.maxEventBytes }, 413);
  const safeName = safeFilename(file.name || `photo${extname(file.name)}`);
  let messageId;
  try {
    messageId = await storage.upload({ bytes, name: safeName, mimeType, eventId: event.id, photoId });
  } catch {
    store.releaseReservation.run(photoId);
    return c.json({ error: 'storage_upload_failed' }, 502);
  }
  try {
    store.addPhoto.run({ id: photoId, eventId: event.id, messageId, name: safeName, mimeType,
      byteSize: bytes.length, sha256: sha256(bytes), now: now(), expiresAt: event.expires_at });
    store.releaseReservation.run(photoId);
  } catch (error) {
    store.releaseReservation.run(photoId);
    try { await storage.delete(messageId); } catch { console.error('orphan Telegram upload requires cleanup', { photoId, messageId }); }
    throw error;
  }
  return c.json({ id: photoId, byteSize: bytes.length, sha256: sha256(bytes) }, 201);
});

app.get('/v1/galleries/:token', (c) => {
  const event = store.eventByGalleryHash(tokenHash(c.req.param('token')));
  if (!event || event.expires_at <= now()) return c.json({ error: 'gallery_not_found' }, 404);
  const photos = store.listPhotos.all(event.id).map(({ id, original_name: name, mime_type: mimeType, byte_size: byteSize, created_at: createdAt }) => ({
    id, name, mimeType, byteSize, createdAt,
    url: `${config.publicOrigin}/v1/galleries/${encodeURIComponent(c.req.param('token'))}/photos/${encodeURIComponent(id)}`,
  }));
  return c.json({ id: event.id, visibility: event.visibility, expiresAt: event.expires_at, photos });
});

app.get('/v1/galleries/:token/photos/:photoId', async (c) => {
  if (!config.telegram) return c.json({ error: 'storage_not_configured' }, 503);
  const event = store.eventByGalleryHash(tokenHash(c.req.param('token')));
  if (!event || event.expires_at <= now()) return c.json({ error: 'photo_not_found' }, 404);
  const photo = store.photo.get(c.req.param('photoId'), event.id);
  if (!photo) return c.json({ error: 'photo_not_found' }, 404);
  try {
    const bytes = await storage.download(photo.telegram_message_id);
    if (sha256(bytes) !== photo.sha256) return c.json({ error: 'integrity_check_failed' }, 502);
    c.header('Content-Type', photo.mime_type);
    c.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(photo.original_name)}`);
    c.header('Cache-Control', event.visibility === 'public' ? 'public, max-age=60' : 'private, no-store');
    c.header('Content-Length', String(bytes.length));
    return c.body(bytes);
  } catch {
    return c.json({ error: 'photo_unavailable' }, 502);
  }
});

app.delete('/v1/photos/:photoId', async (c) => {
  if (!bearerOK(c.req.header('Authorization'))) return c.json({ error: 'unauthorized' }, 401);
  const photo = store.db.prepare('SELECT * FROM photos WHERE id = ?').get(c.req.param('photoId'));
  if (!photo) return c.json({ error: 'photo_not_found' }, 404);
  try { await storage.delete(photo.telegram_message_id); }
  catch { return c.json({ error: 'storage_delete_failed' }, 502); }
  store.removePhoto.run(photo.id);
  return c.body(null, 204);
});

app.post('/v1/events/:eventId/close', async (c) => {
  if (!bearerOK(c.req.header('Authorization'))) return c.json({ error: 'unauthorized' }, 401);
  const closed = store.closeEvent.run(now(), c.req.param('eventId'));
  if (!closed.changes) return c.json({ error: 'event_not_found_or_closed' }, 404);
  return c.json({ id: c.req.param('eventId'), closed: true });
});

app.post('/v1/events/:eventId/rotate-gallery-link', async (c) => {
  if (!bearerOK(c.req.header('Authorization'))) return c.json({ error: 'unauthorized' }, 401);
  const event = store.db.prepare('SELECT id FROM events WHERE id = ?').get(c.req.param('eventId'));
  if (!event) return c.json({ error: 'event_not_found' }, 404);
  const galleryToken = randomToken();
  store.rotateGalleryHash.run(tokenHash(galleryToken), event.id);
  return c.json({ id: event.id, galleryToken });
});

app.post('/internal/cleanup', async (c) => {
  if (!bearerOK(c.req.header('Authorization'))) return c.json({ error: 'unauthorized' }, 401);
  if (!config.telegram) return c.json({ error: 'storage_not_configured' }, 503);
  return c.json(await cleanupExpired());
});

app.get('/', async (c) => c.html(await readFile(new URL('../docs/index.html', import.meta.url), 'utf8')));

const server = await import('@hono/node-server').catch(() => null);
if (!server) {
  console.error('Install @hono/node-server before running the HTTP service.');
  process.exitCode = 1;
} else {
  const httpServer = server.serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => console.log(`camera vault listening on ${info.address}:${info.port}`));
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}; closing camera vault`);
    const timeout = setTimeout(() => process.exit(1), 15_000);
    timeout.unref();
    httpServer.close(async () => {
      await storage.disconnect().catch((error) => console.error('Telegram disconnect failed', error.message));
      store.close();
      clearTimeout(timeout);
      process.exit(0);
    });
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}


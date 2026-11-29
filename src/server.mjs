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
const bearerOK = (header) => {
  const supplied = header?.replace(/^Bearer\s+/i, '') ?? '';
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(config.adminToken).digest();
  return timingSafeEqual(a, b);
};

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  c.header('X-Frame-Options', 'DENY');
  await next();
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

app.post('/v1/upload/:token', bodyLimit({ maxSize: config.maxUploadBytes, onError: (c) => c.json({ error: 'file_too_large', maxBytes: config.maxUploadBytes }, 413) }), async (c) => {
  if (!config.telegram) return c.json({ error: 'storage_not_configured' }, 503);
  const event = store.eventByUploadHash(tokenHash(c.req.param('token')));
  if (!event || event.expires_at <= now() || event.closed_at) return c.json({ error: 'upload_link_expired' }, 410);
  const form = await c.req.formData();
  const file = form.get('file');
  if (!(file instanceof File) || file.size < 1 || file.size > config.maxUploadBytes) return c.json({ error: 'invalid_file' }, 400);
  const mimeType = file.type || 'application/octet-stream';
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(mimeType)) return c.json({ error: 'unsupported_image_type' }, 415);
  const bytes = Buffer.from(await file.arrayBuffer());
  const photoId = randomUUID();
  const safeName = file.name.replace(/[\r\n\0/\\]/g, '_').slice(0, 180) || `photo${extname(file.name)}`;
  let messageId;
  try {
    messageId = await storage.upload({ bytes, name: safeName, mimeType, eventId: event.id, photoId });
  } catch {
    return c.json({ error: 'storage_upload_failed' }, 502);
  }
  store.addPhoto.run({ id: photoId, eventId: event.id, messageId, name: safeName, mimeType,
    byteSize: bytes.length, sha256: sha256(bytes), now: now(), expiresAt: event.expires_at });
  return c.json({ id: photoId, byteSize: bytes.length, sha256: sha256(bytes) }, 201);
});

app.get('/v1/galleries/:token', (c) => {
  const event = store.eventByGalleryHash(tokenHash(c.req.param('token')));
  if (!event || event.expires_at <= now()) return c.json({ error: 'gallery_not_found' }, 404);
  if (event.visibility !== 'public' && c.req.header('X-Gallery-Access') !== c.req.param('token')) return c.json({ error: 'gallery_private' }, 403);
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
  if (event.visibility !== 'public' && c.req.header('X-Gallery-Access') !== c.req.param('token')) return c.json({ error: 'gallery_private' }, 403);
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
  server.serve({ fetch: app.fetch, port: config.port, hostname: '127.0.0.1' }, (info) => console.log(`camera vault listening on ${info.address}:${info.port}`));
}


import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().default('127.0.0.1'),
  PUBLIC_ORIGIN: z.url().default('http://localhost:8787'),
  ADMIN_TOKEN: z.string().min(32),
  DATABASE_URL: z.string().default('./.data/camera.sqlite'),
  TELEGRAM_API_ID: z.coerce.number().int().positive().optional(),
  TELEGRAM_API_HASH: z.string().min(16).optional(),
  TELEGRAM_SESSION_KEY: z.string().min(32).optional(),
  TELEGRAM_SESSION: z.string().min(40).optional(),
  TELEGRAM_STORAGE_CHAT_ID: z.string().optional(),
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(100 * 1024 * 1024).default(75 * 1024 * 1024),
  MAX_PHOTOS_PER_EVENT: z.coerce.number().int().min(1).max(1000).default(12),
  MAX_EVENT_BYTES: z.coerce.number().int().min(1024).max(10 * 1024 * 1024 * 1024).default(1024 * 1024 * 1024),
  DEFAULT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365 * 5).default(90),
});

export function loadConfig(env = process.env) {
  const config = schema.parse(env);
  const telegramFields = [config.TELEGRAM_API_ID, config.TELEGRAM_API_HASH,
    config.TELEGRAM_SESSION_KEY, config.TELEGRAM_SESSION, config.TELEGRAM_STORAGE_CHAT_ID];
  const setCount = telegramFields.filter(Boolean).length;
  if (setCount !== 0 && setCount !== telegramFields.length) {
    throw new Error('Telegram adapter configuration must be complete or entirely unset.');
  }
  return Object.freeze({
    port: config.PORT,
    host: config.HOST,
    publicOrigin: config.PUBLIC_ORIGIN,
    adminToken: config.ADMIN_TOKEN,
    databaseUrl: config.DATABASE_URL,
    maxUploadBytes: config.MAX_UPLOAD_BYTES,
    maxPhotosPerEvent: config.MAX_PHOTOS_PER_EVENT,
    maxEventBytes: config.MAX_EVENT_BYTES,
    defaultRetentionDays: config.DEFAULT_RETENTION_DAYS,
    telegram: setCount === telegramFields.length ? {
      apiId: config.TELEGRAM_API_ID,
      apiHash: config.TELEGRAM_API_HASH,
      sessionKey: config.TELEGRAM_SESSION_KEY,
      encryptedSession: config.TELEGRAM_SESSION,
      storageChatId: config.TELEGRAM_STORAGE_CHAT_ID,
    } : null,
  });
}


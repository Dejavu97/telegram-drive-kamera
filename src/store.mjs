import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function createStore(databaseUrl) {
  const path = resolve(databaseUrl);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('secure_delete = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      owner_ref TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('private', 'public')),
      upload_token_hash TEXT NOT NULL UNIQUE,
      gallery_token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      telegram_message_id TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL CHECK (byte_size > 0),
      sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'deleting'))
    );
    CREATE TABLE IF NOT EXISTS upload_reservations (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      byte_size INTEGER NOT NULL CHECK (byte_size > 0),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS photos_event_created ON photos(event_id, created_at);
    CREATE INDEX IF NOT EXISTS photos_expiry ON photos(expires_at);
    CREATE INDEX IF NOT EXISTS events_expiry ON events(expires_at);
    CREATE INDEX IF NOT EXISTS upload_reservations_event ON upload_reservations(event_id);
  `);
  return {
    db,
    close: () => db.close(),
    eventByUploadHash: (hash) => db.prepare('SELECT * FROM events WHERE upload_token_hash = ?').get(hash),
    eventByGalleryHash: (hash) => db.prepare('SELECT * FROM events WHERE gallery_token_hash = ?').get(hash),
    photoCount: db.prepare("SELECT count(*) AS total FROM photos WHERE event_id = ? AND state = 'ready'"),
    photoBytes: db.prepare("SELECT coalesce(sum(byte_size), 0) AS total FROM photos WHERE event_id = ? AND state = 'ready'"),
    eventReservedBytes: db.prepare('SELECT coalesce(sum(byte_size), 0) AS total FROM upload_reservations WHERE event_id = ?'),
    clearStaleReservations: db.prepare('DELETE FROM upload_reservations WHERE created_at < ?'),
    createEvent: db.prepare(`INSERT INTO events
      (id, owner_ref, visibility, upload_token_hash, gallery_token_hash, expires_at, created_at)
      VALUES (@id, @ownerRef, @visibility, @uploadHash, @galleryHash, @expiresAt, @now)`),
    addPhoto: db.prepare(`INSERT INTO photos
      (id, event_id, telegram_message_id, original_name, mime_type, byte_size, sha256, created_at, expires_at)
      VALUES (@id, @eventId, @messageId, @name, @mimeType, @byteSize, @sha256, @now, @expiresAt)`),
    reservePhoto: db.prepare('INSERT INTO upload_reservations (id, event_id, byte_size, created_at) VALUES (@id, @eventId, @byteSize, @now)'),
    releaseReservation: db.prepare('DELETE FROM upload_reservations WHERE id = ?'),
    listPhotos: db.prepare('SELECT id, original_name, mime_type, byte_size, sha256, created_at FROM photos WHERE event_id = ? AND state = \'ready\' ORDER BY created_at DESC'),
    photo: db.prepare('SELECT * FROM photos WHERE id = ? AND event_id = ? AND state = \'ready\''),
    expiredPhotos: db.prepare('SELECT * FROM photos WHERE expires_at <= ? ORDER BY expires_at LIMIT ?'),
    expiredEvents: db.prepare('SELECT * FROM events WHERE expires_at <= ? ORDER BY expires_at LIMIT ?'),
    markPhotoDeleting: db.prepare("UPDATE photos SET state = 'deleting' WHERE id = ? AND state = 'ready'"),
    deletingPhotos: db.prepare("SELECT * FROM photos WHERE state = 'deleting' ORDER BY expires_at LIMIT ?"),
    removePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),
    removeEvent: db.prepare('DELETE FROM events WHERE id = ?'),
    closeEvent: db.prepare('UPDATE events SET closed_at = ? WHERE id = ? AND closed_at IS NULL'),
    rotateGalleryHash: db.prepare('UPDATE events SET gallery_token_hash = ? WHERE id = ?'),
  };
}


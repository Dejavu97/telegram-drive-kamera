const rows = async (statement) => (await statement.all()).results ?? [];

export function createD1Store(db) {
  const prepare = (sql, ...values) => db.prepare(sql).bind(...values);
  return {
    async eventByUploadHash(hash) {
      return prepare('SELECT * FROM events WHERE upload_token_hash = ?', hash).first();
    },
    async eventByGalleryHash(hash) {
      return prepare('SELECT * FROM events WHERE gallery_token_hash = ?', hash).first();
    },
    async createEvent(event) {
      return prepare(`INSERT INTO events
        (id, owner_ref, visibility, upload_token_hash, gallery_token_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, event.id, event.ownerRef, event.visibility,
      event.uploadHash, event.galleryHash, event.expiresAt, event.now).run();
    },
    async reservePhoto({ id, eventId, byteSize, now, maxPhotos, maxBytes }) {
      const update = await prepare(`UPDATE events SET reserved_count = reserved_count + 1,
        reserved_bytes = reserved_bytes + ? WHERE id = ? AND closed_at IS NULL AND expires_at > ?
          AND photo_count + reserved_count < ?
          AND total_bytes + reserved_bytes + ? <= ?`,
      byteSize, eventId, now, maxPhotos, byteSize, maxBytes).run();
      if (!update.meta.changes) return 'limit';
      try {
        await prepare('INSERT INTO upload_reservations (id, event_id, byte_size, created_at) VALUES (?, ?, ?, ?)',
          id, eventId, byteSize, now).run();
      } catch (error) {
        await prepare(`UPDATE events SET reserved_count = max(0, reserved_count - 1),
          reserved_bytes = max(0, reserved_bytes - ?) WHERE id = ?`, byteSize, eventId).run();
        throw error;
      }
      return 'reserved';
    },
    async clearStaleReservations(before) {
      const stale = await rows(prepare('SELECT id, event_id, byte_size FROM upload_reservations WHERE created_at < ?', before));
      if (!stale.length) return;
      const statements = stale.flatMap(({ id, event_id, byte_size }) => [
        prepare('DELETE FROM upload_reservations WHERE id = ?', id),
        prepare(`UPDATE events SET reserved_count = max(0, reserved_count - 1),
          reserved_bytes = max(0, reserved_bytes - ?) WHERE id = ?`, byte_size, event_id),
      ]);
      await db.batch(statements);
    },
    async releaseReservation(id) {
      const reservation = await prepare('SELECT event_id, byte_size FROM upload_reservations WHERE id = ?', id).first();
      if (!reservation) return;
      await db.batch([
        prepare('DELETE FROM upload_reservations WHERE id = ?', id),
        prepare(`UPDATE events SET reserved_count = max(0, reserved_count - 1),
          reserved_bytes = max(0, reserved_bytes - ?) WHERE id = ?`, reservation.byte_size, reservation.event_id),
      ]);
    },
    async addPhoto(photo) {
      const statements = [
        prepare(`INSERT INTO photos
          (id, event_id, telegram_message_id, original_name, mime_type, byte_size, sha256, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, photo.id, photo.eventId, photo.messageId, photo.name,
        photo.mimeType, photo.byteSize, photo.sha256, photo.now, photo.expiresAt),
        prepare(`UPDATE events SET photo_count = photo_count + 1, total_bytes = total_bytes + ?,
          reserved_count = max(0, reserved_count - 1), reserved_bytes = max(0, reserved_bytes - ?)
          WHERE id = ?`, photo.byteSize, photo.byteSize, photo.eventId),
        prepare('DELETE FROM upload_reservations WHERE id = ?', photo.id),
      ];
      return db.batch(statements);
    },
    async listPhotos(eventId) {
      return rows(prepare(`SELECT id, original_name, mime_type, byte_size, sha256, created_at
        FROM photos WHERE event_id = ? AND state = 'ready' ORDER BY created_at DESC`, eventId));
    },
    async photo(id, eventId) {
      return prepare("SELECT * FROM photos WHERE id = ? AND event_id = ? AND state = 'ready'", id, eventId).first();
    },
    async photoById(id) {
      return prepare('SELECT * FROM photos WHERE id = ?', id).first();
    },
    async removePhoto(id) {
      const photo = await prepare('SELECT event_id, byte_size FROM photos WHERE id = ?', id).first();
      if (!photo) return;
      await db.batch([
        prepare('DELETE FROM photos WHERE id = ?', id),
        prepare(`UPDATE events SET photo_count = max(0, photo_count - 1),
          total_bytes = max(0, total_bytes - ?) WHERE id = ?`, photo.byte_size, photo.event_id),
      ]);
    },
    async closeEvent(now, id) {
      return prepare('UPDATE events SET closed_at = ? WHERE id = ? AND closed_at IS NULL', now, id).run();
    },
    async rotateGalleryHash(hash, id) {
      return prepare('UPDATE events SET gallery_token_hash = ? WHERE id = ?', hash, id).run();
    },
    async expiredPhotos(now, limit) {
      return rows(prepare("SELECT * FROM photos WHERE expires_at <= ? AND state = 'ready' ORDER BY expires_at LIMIT ?", now, limit));
    },
    async deletingPhotos(limit) {
      return rows(prepare("SELECT * FROM photos WHERE state = 'deleting' ORDER BY expires_at LIMIT ?", limit));
    },
    async markPhotoDeleting(id) {
      return prepare("UPDATE photos SET state = 'deleting' WHERE id = ? AND state = 'ready'", id).run();
    },
    async expiredEvents(now, limit) {
      return rows(prepare('SELECT * FROM events WHERE expires_at <= ? ORDER BY expires_at LIMIT ?', now, limit));
    },
    async eventPhotoCount(eventId) {
      const result = await prepare('SELECT count(*) AS total FROM photos WHERE event_id = ?', eventId).first();
      return result?.total ?? 0;
    },
    async removeEvent(id) {
      return prepare('DELETE FROM events WHERE id = ?', id).run();
    },
  };
}

export function createCleanupRunner(store, storage, { batchSize = 100, logger = console } = {}) {
  let running = false;
  return async function cleanupExpired(now = Date.now()) {
    if (running) return { skipped: true };
    running = true;
    let deleted = 0;
    let failed = 0;
    try {
      const due = [...store.expiredPhotos.all(now, batchSize)];
      for (const photo of due) store.markPhotoDeleting.run(photo.id);
      const retryable = [...due, ...store.deletingPhotos.all(batchSize)];
      const seen = new Set();
      for (const photo of retryable) {
        if (seen.has(photo.id)) continue;
        seen.add(photo.id);
        try {
          await storage.delete(photo.telegram_message_id);
          store.removePhoto.run(photo.id);
          deleted += 1;
        } catch (error) {
          failed += 1;
          logger.error('expired photo deletion failed', { photoId: photo.id, error: error?.message });
        }
      }
      const events = store.expiredEvents.all(now, batchSize);
      for (const event of events) {
        const remaining = store.db.prepare('SELECT count(*) AS total FROM photos WHERE event_id = ?').get(event.id).total;
        if (remaining === 0) store.removeEvent.run(event.id);
      }
      return { deleted, failed, eventsVisited: events.length };
    } finally {
      running = false;
    }
  };
}

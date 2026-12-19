import path from 'node:path';
import { openDatabase } from './db.js';
import { BookingEventBus } from './events.js';
import { BookingService } from './bookingService.js';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT ?? 3000);
const DB_PATH = process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'stagepass.db');
const REAPER_INTERVAL_MS = 1000;

const ctx = openDatabase(DB_PATH);
const maxSeqRow = ctx.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit_log').get() as { max_seq: number };
const bus = new BookingEventBus(Number(maxSeqRow?.max_seq ?? 0));
const service = new BookingService(ctx, bus);
const app = createApp(service, bus);

// Proactive background hold reaper (paired with inline lazy reclamation on every write/read)
const reaper = setInterval(() => {
  try {
    service.reclaimExpiredHolds();
  } catch (err) {
    console.error('[reaper error]', err);
  }
}, REAPER_INTERVAL_MS);

const server = app.listen(PORT, () => {
  console.log(`[Stagepass] API & SSE listening on http://localhost:${PORT}`);
  console.log(`[Stagepass] SQLite WAL database: ${DB_PATH}`);
});

function shutdown(signal: string) {
  console.log(`[Stagepass] ${signal} received, shutting down cleanly...`);
  clearInterval(reaper);
  server.close(() => {
    try {
      ctx.db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

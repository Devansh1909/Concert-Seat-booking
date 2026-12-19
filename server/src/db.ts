import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SeatTier } from './types.js';

export interface DbContext {
  db: DatabaseSync;
  withImmediateTransaction<T>(fn: () => T): T;
}

export function openDatabase(dbPath: string): DbContext {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
  `);

  initSchema(db);
  seedIfEmpty(db);

  const withImmediateTransaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if connection already closed/aborted
      }
      throw err;
    }
  };

  return { db, withImmediateTransaction };
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shows (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      tour_subtitle TEXT NOT NULL,
      venue TEXT NOT NULL,
      city TEXT NOT NULL,
      doors_at TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      hold_ttl_seconds INTEGER NOT NULL CHECK (hold_ttl_seconds > 0),
      max_seats_per_hold INTEGER NOT NULL CHECK (max_seats_per_hold > 0),
      service_fee_rate_bps INTEGER NOT NULL CHECK (service_fee_rate_bps >= 0)
    );

    CREATE TABLE IF NOT EXISTS seats (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      section TEXT NOT NULL,
      section_label TEXT NOT NULL,
      row_label TEXT NOT NULL,
      seat_number INTEGER NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('FLOOR', 'LOWER', 'CLUB', 'BALCONY')),
      price_cents INTEGER NOT NULL CHECK (price_cents > 0),
      sightline_note TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'HELD', 'SOLD')),
      hold_id TEXT,
      held_by_user_id TEXT,
      hold_expires_at INTEGER,
      order_id TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      UNIQUE (show_id, section, row_label, seat_number)
    );

    CREATE TABLE IF NOT EXISTS holds (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED', 'RELEASED')),
      subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
      service_fee_cents INTEGER NOT NULL CHECK (service_fee_cents >= 0),
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      released_at INTEGER,
      confirmed_at INTEGER,
      order_id TEXT,
      idempotency_key TEXT UNIQUE
    );

    CREATE TABLE IF NOT EXISTS hold_seats (
      hold_id TEXT NOT NULL REFERENCES holds(id) ON DELETE CASCADE,
      seat_id TEXT NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
      price_cents INTEGER NOT NULL CHECK (price_cents > 0),
      PRIMARY KEY (hold_id, seat_id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      show_id TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      hold_id TEXT NOT NULL REFERENCES holds(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      buyer_name TEXT NOT NULL,
      buyer_email TEXT NOT NULL,
      subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
      service_fee_cents INTEGER NOT NULL CHECK (service_fee_cents >= 0),
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      status TEXT NOT NULL CHECK (status IN ('PAID', 'REFUNDED', 'REJECTED')),
      payment_ref TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      failure_reason TEXT,
      created_at INTEGER NOT NULL
    );

    -- One paid order per hold (prevents double-charging the same hold)
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_paid_per_hold
      ON orders(hold_id) WHERE status = 'PAID';

    -- Hard DB-level invariant: a seat can physically NEVER be sold to two orders.
    CREATE TABLE IF NOT EXISTS sold_seats (
      seat_id TEXT PRIMARY KEY REFERENCES seats(id) ON DELETE CASCADE,
      show_id TEXT NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      sold_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seq INTEGER NOT NULL,
      show_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      hold_id TEXT,
      order_id TEXT,
      seat_ids_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Hot-path indexes
    CREATE INDEX IF NOT EXISTS idx_seats_show_status ON seats(show_id, status);
    CREATE INDEX IF NOT EXISTS idx_seats_hold ON seats(hold_id) WHERE hold_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_holds_active_expiry ON holds(expires_at) WHERE status = 'ACTIVE';
    CREATE INDEX IF NOT EXISTS idx_holds_user_active ON holds(user_id, show_id) WHERE status = 'ACTIVE';
    CREATE INDEX IF NOT EXISTS idx_orders_show ON orders(show_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_show_id ON audit_log(show_id, id DESC);
  `);
}

interface SeatSeedSpec {
  section: string;
  sectionLabel: string;
  tier: SeatTier;
  priceCents: number;
  sightlineNote: string;
  rows: Array<{ label: string; count: number; prefix: string }>;
}

const SHOW_SEEDS: Array<{
  id: string;
  title: string;
  artist: string;
  tourSubtitle: string;
  venue: string;
  city: string;
  doorsAt: string;
  startsAt: string;
  holdTtlSeconds: number;
  maxSeatsPerHold: number;
  serviceFeeRateBps: number;
  codePrefix: string;
  sections: SeatSeedSpec[];
  preSoldSeats: string[];
}> = [
  {
    id: 'khruangbin-meridian',
    title: 'A La Sala — Live in the Round',
    artist: 'Khruangbin',
    tourSubtitle: 'Autumn Amphitheater Residency · Night 1 of 2',
    venue: 'Meridian Amphitheater',
    city: 'Austin, TX',
    doorsAt: '2026-11-14T18:30:00-06:00',
    startsAt: '2026-11-14T20:00:00-06:00',
    holdTtlSeconds: 120,
    maxSeatsPerHold: 6,
    serviceFeeRateBps: 800,
    codePrefix: 'M1',
    sections: [
      {
        section: 'FLOOR',
        sectionLabel: 'Floor Pit',
        tier: 'FLOOR',
        priceCents: 18500,
        sightlineNote: 'Direct center sightline, standing/seated riser front of stage.',
        rows: [
          { label: 'A', count: 12, prefix: 'FL' },
          { label: 'B', count: 14, prefix: 'FL' },
          { label: 'C', count: 16, prefix: 'FL' },
        ],
      },
      {
        section: 'LOWER',
        sectionLabel: 'Lower Bowl',
        tier: 'LOWER',
        priceCents: 12500,
        sightlineNote: 'Raked orchestra bowl with crisp acoustic projection.',
        rows: [
          { label: 'D', count: 18, prefix: 'LB' },
          { label: 'E', count: 20, prefix: 'LB' },
          { label: 'F', count: 22, prefix: 'LB' },
        ],
      },
      {
        section: 'CLUB',
        sectionLabel: 'Club Mezzanine',
        tier: 'CLUB',
        priceCents: 9500,
        sightlineNote: 'Elevated mezzanine lip with full lighting-rig panorama.',
        rows: [
          { label: 'G', count: 22, prefix: 'CM' },
          { label: 'H', count: 24, prefix: 'CM' },
        ],
      },
      {
        section: 'BALCONY',
        sectionLabel: 'Upper Balcony',
        tier: 'BALCONY',
        priceCents: 6000,
        sightlineNote: 'Panoramic acoustic sweep across the amphitheater dome.',
        rows: [
          { label: 'J', count: 26, prefix: 'UB' },
          { label: 'K', count: 26, prefix: 'UB' },
        ],
      },
    ],
    // Keep hero front-row seats (FL-A01, FL-A06, FL-A07, etc.) free for users & demos
    preSoldSeats: [
      'FL-A03', 'FL-A04', 'FL-A10', 'FL-A11',
      'FL-B02', 'FL-B03', 'FL-B07', 'FL-B08', 'FL-B13',
      'FL-C05', 'FL-C06', 'FL-C11', 'FL-C12',
      'LB-D04', 'LB-D05', 'LB-D06', 'LB-D14', 'LB-D15',
      'LB-E01', 'LB-E02', 'LB-E09', 'LB-E10', 'LB-E18', 'LB-E19',
      'LB-F07', 'LB-F08', 'LB-F15', 'LB-F16',
      'CM-G03', 'CM-G04', 'CM-G12', 'CM-G13', 'CM-G20',
      'CM-H08', 'CM-H09', 'CM-H17', 'CM-H18',
      'UB-J05', 'UB-J06', 'UB-J14', 'UB-J15', 'UB-J22',
      'UB-K10', 'UB-K11',
    ],
  },
  {
    id: 'nils-frahm-hall',
    title: 'Music for Acoustic Halls',
    artist: 'Nils Frahm',
    tourSubtitle: 'Intimate Piano & Analogue Modular Performance',
    venue: 'Grand Acoustic Hall',
    city: 'Chicago, IL',
    doorsAt: '2026-11-20T19:30:00-06:00',
    startsAt: '2026-11-20T21:00:00-06:00',
    holdTtlSeconds: 120,
    maxSeatsPerHold: 6,
    serviceFeeRateBps: 750,
    codePrefix: 'G1',
    sections: [
      {
        section: 'FLOOR',
        sectionLabel: 'Orchestra Pit',
        tier: 'FLOOR',
        priceCents: 16500,
        sightlineNote: 'Near-field acoustic placement directly facing the grand piano.',
        rows: [
          { label: 'A', count: 10, prefix: 'FL' },
          { label: 'B', count: 12, prefix: 'FL' },
        ],
      },
      {
        section: 'LOWER',
        sectionLabel: 'Parterre Bowl',
        tier: 'LOWER',
        priceCents: 11500,
        sightlineNote: 'Balanced reverberation sweet spot beneath the wooden canopy.',
        rows: [
          { label: 'C', count: 16, prefix: 'LB' },
          { label: 'D', count: 18, prefix: 'LB' },
          { label: 'E', count: 20, prefix: 'LB' },
        ],
      },
      {
        section: 'CLUB',
        sectionLabel: 'Dress Circle',
        tier: 'CLUB',
        priceCents: 8500,
        sightlineNote: 'Clear overhead view of keyboard and modular desk.',
        rows: [
          { label: 'F', count: 20, prefix: 'CM' },
          { label: 'G', count: 22, prefix: 'CM' },
        ],
      },
      {
        section: 'BALCONY',
        sectionLabel: 'Gallery',
        tier: 'BALCONY',
        priceCents: 5500,
        sightlineNote: 'High cedar gallery favored by acoustic purists.',
        rows: [
          { label: 'H', count: 24, prefix: 'UB' },
        ],
      },
    ],
    preSoldSeats: [
      'FL-A05', 'FL-A06',
      'FL-B03', 'FL-B04', 'FL-B09',
      'LB-C07', 'LB-C08', 'LB-C09',
      'LB-D11', 'LB-D12',
      'CM-F05', 'CM-F06', 'CM-F16',
    ],
  },
];

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function seatCodeFor(prefix: string, rowLabel: string, seatNumber: number): string {
  return `${prefix}-${rowLabel}${pad2(seatNumber)}`;
}

function makeSeatId(showPrefix: string, code: string): string {
  // Keep clean human-readable seat IDs; prefix with show code only when needed for uniqueness
  return showPrefix === 'M1' ? code : `${showPrefix}:${code}`;
}

function seedIfEmpty(db: DatabaseSync): void {
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM shows').get() as { cnt: number };
  if (Number(existing.cnt) > 0) return;

  seedAllShows(db);
}

export function seedAllShows(db: DatabaseSync): void {
  const insertShow = db.prepare(`
    INSERT INTO shows (
      id, title, artist, tour_subtitle, venue, city, doors_at, starts_at,
      hold_ttl_seconds, max_seats_per_hold, service_fee_rate_bps
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSeat = db.prepare(`
    INSERT INTO seats (
      id, show_id, section, section_label, row_label, seat_number,
      tier, price_cents, sightline_note, status, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', 0)
  `);

  const insertHold = db.prepare(`
    INSERT INTO holds (
      id, show_id, user_id, status, subtotal_cents, service_fee_cents, total_cents,
      created_at, expires_at, confirmed_at, order_id, idempotency_key
    ) VALUES (?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertHoldSeat = db.prepare(`
    INSERT INTO hold_seats (hold_id, seat_id, price_cents) VALUES (?, ?, ?)
  `);

  const insertOrder = db.prepare(`
    INSERT INTO orders (
      id, show_id, hold_id, user_id, buyer_name, buyer_email,
      subtotal_cents, service_fee_cents, total_cents, status,
      payment_ref, idempotency_key, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAID', ?, ?, ?)
  `);

  const insertSoldSeat = db.prepare(`
    INSERT INTO sold_seats (seat_id, show_id, order_id, sold_at) VALUES (?, ?, ?, ?)
  `);

  const markSeatSold = db.prepare(`
    UPDATE seats SET status = 'SOLD', order_id = ?, version = 1 WHERE id = ?
  `);

  const now = Date.now();

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const show of SHOW_SEEDS) {
      insertShow.run(
        show.id,
        show.title,
        show.artist,
        show.tourSubtitle,
        show.venue,
        show.city,
        show.doorsAt,
        show.startsAt,
        show.holdTtlSeconds,
        show.maxSeatsPerHold,
        show.serviceFeeRateBps,
      );

      const priceMap = new Map<string, number>();

      for (const sec of show.sections) {
        for (const row of sec.rows) {
          for (let num = 1; num <= row.count; num++) {
            const code = seatCodeFor(row.prefix, row.label, num);
            const id = makeSeatId(show.codePrefix, code);
            insertSeat.run(
              id,
              show.id,
              sec.section,
              sec.sectionLabel,
              row.label,
              num,
              sec.tier,
              sec.priceCents,
              sec.sightlineNote,
            );
            priceMap.set(code, sec.priceCents);
          }
        }
      }

      // Seed realistic early box-office sales so the map feels authentic right away
      // Every pre-sold seat goes through the FULL holds -> orders -> sold_seats ledger
      // so database invariants start 100% clean.
      if (show.preSoldSeats.length > 0) {
        const orderId = `ORD-SEED-${show.codePrefix}`;
        const holdId = `HLD-SEED-${show.codePrefix}`;
        let subtotal = 0;
        const resolvedSeatIds: Array<{ id: string; price: number }> = [];
        for (const code of show.preSoldSeats) {
          const price = priceMap.get(code);
          if (!price) continue;
          resolvedSeatIds.push({ id: makeSeatId(show.codePrefix, code), price });
          subtotal += price;
        }
        const fee = Math.round((subtotal * show.serviceFeeRateBps) / 10000);
        const total = subtotal + fee;
        const seedTs = now - 60 * 60 * 1000;

        insertHold.run(
          holdId,
          show.id,
          'box-office-presale',
          subtotal,
          fee,
          total,
          seedTs,
          seedTs + show.holdTtlSeconds * 1000,
          seedTs + 15000,
          orderId,
          `idem-seed-${show.codePrefix}`,
        );

        insertOrder.run(
          orderId,
          show.id,
          holdId,
          'box-office-presale',
          'Artist Presale Batch',
          'presale@stagepass.local',
          subtotal,
          fee,
          total,
          `PAY-SEED-${show.codePrefix}`,
          `idem-pay-seed-${show.codePrefix}`,
          seedTs + 15000,
        );

        for (const item of resolvedSeatIds) {
          insertHoldSeat.run(holdId, item.id, item.price);
          insertSoldSeat.run(item.id, show.id, orderId, seedTs + 15000);
          markSeatSold.run(orderId, item.id);
        }
      }
    }

    db.prepare(`
      INSERT INTO audit_log (seq, show_id, event_type, actor_id, hold_id, order_id, seat_ids_json, summary, metadata_json, created_at)
      VALUES (1, 'khruangbin-meridian', 'SHOW_RESET', 'system', NULL, 'ORD-SEED-M1', '[]', 'Box office opened for Khruangbin — presale allocation locked.', '{"presold":44}', ?)
    `).run(now - 60 * 1000);

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

export function resetShowData(db: DatabaseSync, showId: string): void {
  const seed = SHOW_SEEDS.find((s) => s.id === showId);
  if (!seed) {
    throw new Error(`Unknown show: ${showId}`);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM sold_seats WHERE show_id = ?').run(showId);
    db.prepare('DELETE FROM orders WHERE show_id = ?').run(showId);
    db.prepare('DELETE FROM holds WHERE show_id = ?').run(showId);
    db.prepare(`
      UPDATE seats
      SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, order_id = NULL, version = version + 1
      WHERE show_id = ?
    `).run(showId);

    // Re-apply initial presale batch for realism
    const priceRows = db.prepare('SELECT id, price_cents FROM seats WHERE show_id = ?').all(showId) as Array<{
      id: string;
      price_cents: number;
    }>;
    const priceById = new Map(priceRows.map((r) => [r.id, Number(r.price_cents)]));
    const resolved = seed.preSoldSeats
      .map((code) => makeSeatId(seed.codePrefix, code))
      .filter((id) => priceById.has(id))
      .map((id) => ({ id, price: priceById.get(id)! }));

    if (resolved.length > 0) {
      const now = Date.now();
      const orderId = `ORD-SEED-${seed.codePrefix}-${now.toString(36).toUpperCase()}`;
      const holdId = `HLD-SEED-${seed.codePrefix}-${now.toString(36).toUpperCase()}`;
      const subtotal = resolved.reduce((acc, s) => acc + s.price, 0);
      const fee = Math.round((subtotal * seed.serviceFeeRateBps) / 10000);
      const total = subtotal + fee;

      db.prepare(`
        INSERT INTO holds (
          id, show_id, user_id, status, subtotal_cents, service_fee_cents, total_cents,
          created_at, expires_at, confirmed_at, order_id, idempotency_key
        ) VALUES (?, ?, 'box-office-presale', 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(holdId, showId, subtotal, fee, total, now, now + seed.holdTtlSeconds * 1000, now, orderId, `idem-${holdId}`);

      db.prepare(`
        INSERT INTO orders (
          id, show_id, hold_id, user_id, buyer_name, buyer_email,
          subtotal_cents, service_fee_cents, total_cents, status,
          payment_ref, idempotency_key, created_at
        ) VALUES (?, ?, ?, 'box-office-presale', 'Artist Presale Batch', 'presale@stagepass.local', ?, ?, ?, 'PAID', ?, ?, ?)
      `).run(orderId, showId, holdId, subtotal, fee, total, `PAY-${orderId}`, `idem-pay-${orderId}`, now);

      const insHS = db.prepare('INSERT INTO hold_seats (hold_id, seat_id, price_cents) VALUES (?, ?, ?)');
      const insSold = db.prepare('INSERT INTO sold_seats (seat_id, show_id, order_id, sold_at) VALUES (?, ?, ?, ?)');
      const updSeat = db.prepare("UPDATE seats SET status = 'SOLD', order_id = ?, version = version + 1 WHERE id = ?");

      for (const item of resolved) {
        insHS.run(holdId, item.id, item.price);
        insSold.run(item.id, showId, orderId, now);
        updSeat.run(orderId, item.id);
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

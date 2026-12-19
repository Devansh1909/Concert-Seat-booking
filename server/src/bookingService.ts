import crypto from 'node:crypto';
import type { DbContext } from './db.js';
import { resetShowData } from './db.js';
import type { BookingEventBus } from './events.js';
import type {
  AuditEventType,
  AuditLogDTO,
  HoldDTO,
  HoldStatus,
  InvariantReport,
  OrderDTO,
  OrderStatus,
  PaymentScenario,
  SeatDTO,
  SeatStatus,
  SeatTier,
  ShowDTO,
} from './types.js';

export class BookingError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BookingError';
  }
}

interface RawSeatRow {
  id: string;
  show_id: string;
  section: string;
  section_label: string;
  row_label: string;
  seat_number: number;
  tier: SeatTier;
  price_cents: number;
  sightline_note: string;
  status: SeatStatus;
  hold_id: string | null;
  held_by_user_id: string | null;
  hold_expires_at: number | null;
  order_id: string | null;
  version: number;
}

interface RawHoldRow {
  id: string;
  show_id: string;
  user_id: string;
  status: HoldStatus;
  subtotal_cents: number;
  service_fee_cents: number;
  total_cents: number;
  created_at: number;
  expires_at: number;
  released_at: number | null;
  confirmed_at: number | null;
  order_id: string | null;
  idempotency_key: string | null;
}

interface RawOrderRow {
  id: string;
  show_id: string;
  hold_id: string;
  user_id: string;
  buyer_name: string;
  buyer_email: string;
  subtotal_cents: number;
  service_fee_cents: number;
  total_cents: number;
  status: OrderStatus;
  payment_ref: string;
  idempotency_key: string;
  failure_reason: string | null;
  created_at: number;
}

function mapSeat(row: RawSeatRow): SeatDTO {
  return {
    id: String(row.id),
    showId: String(row.show_id),
    section: String(row.section),
    sectionLabel: String(row.section_label),
    rowLabel: String(row.row_label),
    seatNumber: Number(row.seat_number),
    tier: row.tier as SeatTier,
    priceCents: Number(row.price_cents),
    sightlineNote: String(row.sightline_note),
    status: row.status as SeatStatus,
    holdId: row.hold_id ? String(row.hold_id) : null,
    heldByUserId: row.held_by_user_id ? String(row.held_by_user_id) : null,
    holdExpiresAt: row.hold_expires_at !== null && row.hold_expires_at !== undefined ? Number(row.hold_expires_at) : null,
    orderId: row.order_id ? String(row.order_id) : null,
    version: Number(row.version),
  };
}

function genId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

export class BookingService {
  private clock: () => number;

  constructor(
    private readonly ctx: DbContext,
    private readonly bus: BookingEventBus,
    clock?: () => number,
  ) {
    this.clock = clock ?? (() => Date.now());
  }

  now(): number {
    return this.clock();
  }

  private writeAudit(
    showId: string,
    eventType: AuditEventType,
    actorId: string,
    seatIds: string[],
    summary: string,
    opts?: { holdId?: string | null; orderId?: string | null; metadata?: Record<string, unknown>; ts?: number },
  ): AuditLogDTO {
    const seq = this.bus.nextSeq();
    const createdAt = opts?.ts ?? this.now();
    const metadata = opts?.metadata ?? {};
    const holdId = opts?.holdId ?? null;
    const orderId = opts?.orderId ?? null;

    const info = this.ctx.db
      .prepare(`
        INSERT INTO audit_log (
          seq, show_id, event_type, actor_id, hold_id, order_id,
          seat_ids_json, summary, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        seq,
        showId,
        eventType,
        actorId,
        holdId,
        orderId,
        JSON.stringify(seatIds),
        summary,
        JSON.stringify(metadata),
        createdAt,
      );

    return {
      id: Number(info.lastInsertRowid),
      seq,
      showId,
      eventType,
      actorId,
      holdId,
      orderId,
      seatIds,
      summary,
      metadata,
      createdAt,
    };
  }

  private getShowCounts(showId: string) {
    const row = this.ctx.db
      .prepare(`
        SELECT
          COUNT(*) AS total_seats,
          SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available_seats,
          SUM(CASE WHEN status = 'HELD' THEN 1 ELSE 0 END) AS held_seats,
          SUM(CASE WHEN status = 'SOLD' THEN 1 ELSE 0 END) AS sold_seats
        FROM seats
        WHERE show_id = ?
      `)
      .get(showId) as {
      total_seats: number;
      available_seats: number | null;
      held_seats: number | null;
      sold_seats: number | null;
    };

    return {
      totalSeats: Number(row.total_seats ?? 0),
      availableSeats: Number(row.available_seats ?? 0),
      heldSeats: Number(row.held_seats ?? 0),
      soldSeats: Number(row.sold_seats ?? 0),
    };
  }

  private getSeatsByIds(seatIds: string[]): SeatDTO[] {
    if (seatIds.length === 0) return [];
    const placeholders = seatIds.map(() => '?').join(',');
    const rows = this.ctx.db
      .prepare(`SELECT * FROM seats WHERE id IN (${placeholders}) ORDER BY id ASC`)
      .all(...seatIds) as unknown as RawSeatRow[];
    return rows.map(mapSeat);
  }

  private buildHoldDTO(row: RawHoldRow): HoldDTO {
    const seatIdRows = this.ctx.db
      .prepare('SELECT seat_id FROM hold_seats WHERE hold_id = ? ORDER BY seat_id ASC')
      .all(row.id) as Array<{ seat_id: string }>;
    const seatIds = seatIdRows.map((r) => String(r.seat_id));
    return {
      id: String(row.id),
      showId: String(row.show_id),
      userId: String(row.user_id),
      status: row.status as HoldStatus,
      seatIds,
      seats: this.getSeatsByIds(seatIds),
      subtotalCents: Number(row.subtotal_cents),
      serviceFeeCents: Number(row.service_fee_cents),
      totalCents: Number(row.total_cents),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      releasedAt: row.released_at !== null && row.released_at !== undefined ? Number(row.released_at) : null,
      confirmedAt: row.confirmed_at !== null && row.confirmed_at !== undefined ? Number(row.confirmed_at) : null,
      orderId: row.order_id ? String(row.order_id) : null,
    };
  }

  private buildOrderDTO(row: RawOrderRow): OrderDTO {
    const seatRows = this.ctx.db
      .prepare('SELECT seat_id FROM hold_seats WHERE hold_id = ? ORDER BY seat_id ASC')
      .all(row.hold_id) as Array<{ seat_id: string }>;
    return {
      id: String(row.id),
      showId: String(row.show_id),
      holdId: String(row.hold_id),
      userId: String(row.user_id),
      buyerName: String(row.buyer_name),
      buyerEmail: String(row.buyer_email),
      seatIds: seatRows.map((r) => String(r.seat_id)),
      subtotalCents: Number(row.subtotal_cents),
      serviceFeeCents: Number(row.service_fee_cents),
      totalCents: Number(row.total_cents),
      status: row.status as OrderStatus,
      paymentRef: String(row.payment_ref),
      idempotencyKey: String(row.idempotency_key),
      failureReason: row.failure_reason ? String(row.failure_reason) : null,
      createdAt: Number(row.created_at),
    };
  }

  listShows(): ShowDTO[] {
    this.reclaimExpiredHolds();
    const rows = this.ctx.db.prepare('SELECT * FROM shows ORDER BY starts_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const id = String(r.id);
      const counts = this.getShowCounts(id);
      const prices = this.ctx.db
        .prepare('SELECT MIN(price_cents) AS min_p, MAX(price_cents) AS max_p FROM seats WHERE show_id = ?')
        .get(id) as { min_p: number; max_p: number };

      return {
        id,
        title: String(r.title),
        artist: String(r.artist),
        tourSubtitle: String(r.tour_subtitle),
        venue: String(r.venue),
        city: String(r.city),
        doorsAt: String(r.doors_at),
        startsAt: String(r.starts_at),
        holdTtlSeconds: Number(r.hold_ttl_seconds),
        maxSeatsPerHold: Number(r.max_seats_per_hold),
        serviceFeeRateBps: Number(r.service_fee_rate_bps),
        ...counts,
        minPriceCents: Number(prices.min_p ?? 0),
        maxPriceCents: Number(prices.max_p ?? 0),
      };
    });
  }

  getShowState(showId: string, userId?: string): {
    show: ShowDTO;
    seats: SeatDTO[];
    activeHold: HoldDTO | null;
    serverTime: number;
    seq: number;
  } {
    this.reclaimExpiredHolds(showId);
    const r = this.ctx.db
      .prepare('SELECT * FROM shows WHERE id = ?')
      .get(showId) as Record<string, unknown> | undefined;
    if (!r) {
      throw new BookingError('SHOW_NOT_FOUND', 404, `Show '${showId}' was not found.`);
    }
    const counts = this.getShowCounts(showId);
    const prices = this.ctx.db
      .prepare('SELECT MIN(price_cents) AS min_p, MAX(price_cents) AS max_p FROM seats WHERE show_id = ?')
      .get(showId) as { min_p: number; max_p: number };
    const show: ShowDTO = {
      id: String(r.id),
      title: String(r.title),
      artist: String(r.artist),
      tourSubtitle: String(r.tour_subtitle),
      venue: String(r.venue),
      city: String(r.city),
      doorsAt: String(r.doors_at),
      startsAt: String(r.starts_at),
      holdTtlSeconds: Number(r.hold_ttl_seconds),
      maxSeatsPerHold: Number(r.max_seats_per_hold),
      serviceFeeRateBps: Number(r.service_fee_rate_bps),
      ...counts,
      minPriceCents: Number(prices.min_p ?? 0),
      maxPriceCents: Number(prices.max_p ?? 0),
    };

    const seatRows = this.ctx.db
      .prepare('SELECT * FROM seats WHERE show_id = ? ORDER BY row_label ASC, seat_number ASC')
      .all(showId) as unknown as RawSeatRow[];

    let activeHold: HoldDTO | null = null;
    if (userId) {
      const holdRow = this.ctx.db
        .prepare(`
          SELECT * FROM holds
          WHERE show_id = ? AND user_id = ? AND status = 'ACTIVE' AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(showId, userId, this.now()) as unknown as RawHoldRow | undefined;
      if (holdRow) {
        activeHold = this.buildHoldDTO(holdRow);
      }
    }

    return {
      show,
      seats: seatRows.map(mapSeat),
      activeHold,
      serverTime: this.now(),
      seq: this.bus.currentSeq(),
    };
  }

  /**
   * Reclaims all expired ACTIVE holds in an atomic transaction.
   * Called both lazily inside mutations/reads and proactively every second by the background reaper.
   */
  reclaimExpiredHolds(showId?: string): { reclaimedHolds: number; reclaimedSeats: number } {
    const now = this.now();
    const pendingBroadcasts: Array<{ showId: string; seatIds: string[]; audit: AuditLogDTO }> = [];

    const summary = this.ctx.withImmediateTransaction(() => {
      const expiredHolds = showId
        ? (this.ctx.db
            .prepare(`
              SELECT id, show_id, user_id, expires_at
              FROM holds
              WHERE status = 'ACTIVE' AND expires_at <= ? AND show_id = ?
            `)
            .all(now, showId) as Array<{ id: string; show_id: string; user_id: string; expires_at: number }>)
        : (this.ctx.db
            .prepare(`
              SELECT id, show_id, user_id, expires_at
              FROM holds
              WHERE status = 'ACTIVE' AND expires_at <= ?
            `)
            .all(now) as Array<{ id: string; show_id: string; user_id: string; expires_at: number }>);

      let reclaimedSeats = 0;
      const updateHold = this.ctx.db.prepare(
        "UPDATE holds SET status = 'EXPIRED', released_at = ? WHERE id = ? AND status = 'ACTIVE'",
      );
      const getSeatIdsForHold = this.ctx.db.prepare(
        "SELECT id FROM seats WHERE hold_id = ? AND status = 'HELD'",
      );
      const releaseSeat = this.ctx.db.prepare(`
        UPDATE seats
        SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
        WHERE hold_id = ? AND status = 'HELD'
      `);

      for (const h of expiredHolds) {
        const res = updateHold.run(now, h.id);
        if (Number(res.changes) === 0) continue;

        const seats = getSeatIdsForHold.all(h.id) as Array<{ id: string }>;
        const seatIds = seats.map((s) => String(s.id));
        const released = releaseSeat.run(h.id);
        reclaimedSeats += Number(released.changes);

        const audit = this.writeAudit(
          String(h.show_id),
          'HOLD_EXPIRED',
          String(h.user_id),
          seatIds,
          `Hold ${h.id} expired — ${seatIds.length} seat(s) returned to sale.`,
          { holdId: String(h.id), ts: now, metadata: { expiredAt: Number(h.expires_at) } },
        );

        pendingBroadcasts.push({ showId: String(h.show_id), seatIds, audit });
      }

      return { reclaimedHolds: pendingBroadcasts.length, reclaimedSeats };
    });

    // Emit SSE events ONLY after SQLite COMMIT succeeded
    for (const item of pendingBroadcasts) {
      this.bus.emitAudit(item.audit);
      if (item.seatIds.length > 0) {
        this.bus.emitSeatUpdate({
          showId: item.showId,
          reason: 'HOLD_EXPIRED',
          timestamp: now,
          seats: this.getSeatsByIds(item.seatIds),
          counts: this.getShowCounts(item.showId),
        });
      }
    }

    return summary;
  }

  /**
   * Atomically holds all requested seats or none (all-or-nothing).
   * Prevents partial holds, deadlocks (canonical seat ID sort), and stale-expiry blocking.
   */
  createHold(input: {
    showId: string;
    userId: string;
    seatIds: string[];
    ttlSeconds?: number;
    idempotencyKey?: string;
    skipAuditOnConflict?: boolean;
  }): HoldDTO {
    const cleanUserId = input.userId.trim();
    if (!cleanUserId) {
      throw new BookingError('INVALID_USER', 400, 'A buyer session identifier is required.');
    }

    // Deduplicate and sort canonically to prevent lock-order deadlocks on multi-seat holds
    const uniqueSortedIds = Array.from(new Set(input.seatIds.map((id) => id.trim()).filter(Boolean))).sort();
    if (uniqueSortedIds.length === 0) {
      throw new BookingError('EMPTY_SELECTION', 400, 'Select at least one seat to hold.');
    }

    const now = this.now();
    let expiredBroadcasts: Array<{ showId: string; seatIds: string[]; audit: AuditLogDTO }> = [];
    let conflictAudit: AuditLogDTO | null = null;
    let createdAudit: AuditLogDTO | null = null;
    let isReplay = false;

    const txResult = this.ctx.withImmediateTransaction((): { hold?: HoldDTO; error?: BookingError } => {
      // 1. Check idempotency key for safe client retries
      if (input.idempotencyKey) {
        const existingHold = this.ctx.db
          .prepare('SELECT * FROM holds WHERE idempotency_key = ?')
          .get(input.idempotencyKey) as unknown as RawHoldRow | undefined;
        if (existingHold) {
          if (String(existingHold.user_id) !== cleanUserId) {
            return {
              error: new BookingError('IDEMPOTENCY_CONFLICT', 409, 'Idempotency key belongs to another buyer.'),
            };
          }
          isReplay = true;
          return { hold: this.buildHoldDTO(existingHold) };
        }
      }

      // 2. Load show policy
      const showRow = this.ctx.db
        .prepare('SELECT * FROM shows WHERE id = ?')
        .get(input.showId) as Record<string, unknown> | undefined;
      if (!showRow) {
        return { error: new BookingError('SHOW_NOT_FOUND', 404, `Show '${input.showId}' not found.`) };
      }

      const maxSeats = Number(showRow.max_seats_per_hold);
      if (uniqueSortedIds.length > maxSeats) {
        return {
          error: new BookingError(
            'MAX_SEATS_EXCEEDED',
            400,
            `You can hold at most ${maxSeats} seats at once.`,
            { maxSeats },
          ),
        };
      }

      // 3. Lazy inline expiration for any expired active holds affecting this show
      const expiredHolds = this.ctx.db
        .prepare(`
          SELECT id, show_id, user_id, expires_at
          FROM holds
          WHERE status = 'ACTIVE' AND expires_at <= ? AND show_id = ?
        `)
        .all(now, input.showId) as Array<{ id: string; show_id: string; user_id: string; expires_at: number }>;

      for (const h of expiredHolds) {
        this.ctx.db.prepare("UPDATE holds SET status = 'EXPIRED', released_at = ? WHERE id = ?").run(now, h.id);
        const sRows = this.ctx.db
          .prepare("SELECT id FROM seats WHERE hold_id = ? AND status = 'HELD'")
          .all(h.id) as Array<{ id: string }>;
        const sIds = sRows.map((s) => String(s.id));
        this.ctx.db
          .prepare(`
            UPDATE seats
            SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
            WHERE hold_id = ? AND status = 'HELD'
          `)
          .run(h.id);
        const audit = this.writeAudit(
          input.showId,
          'HOLD_EXPIRED',
          String(h.user_id),
          sIds,
          `Hold ${h.id} reclaimed inline during new hold request.`,
          { holdId: String(h.id), ts: now },
        );
        expiredBroadcasts.push({ showId: input.showId, seatIds: sIds, audit });
      }

      // 4. Inspect all requested seats (after reclamation)
      const placeholders = uniqueSortedIds.map(() => '?').join(',');
      const seatRows = this.ctx.db
        .prepare(`SELECT * FROM seats WHERE show_id = ? AND id IN (${placeholders}) ORDER BY id ASC`)
        .all(input.showId, ...uniqueSortedIds) as unknown as RawSeatRow[];

      if (seatRows.length !== uniqueSortedIds.length) {
        const found = new Set(seatRows.map((s) => String(s.id)));
        const missing = uniqueSortedIds.filter((id) => !found.has(id));
        return {
          error: new BookingError(
            'SEAT_NOT_FOUND',
            404,
            `Seat(s) not found for this show: ${missing.join(', ')}`,
            { missing },
          ),
        };
      }

      const conflicts = seatRows
        .filter((s) => s.status !== 'AVAILABLE')
        .map((s) => ({
          seatId: String(s.id),
          status: s.status as SeatStatus,
          heldByCurrentUser: s.held_by_user_id === cleanUserId,
          expiresAt: s.hold_expires_at ? Number(s.hold_expires_at) : null,
        }));

      if (conflicts.length > 0) {
        if (!input.skipAuditOnConflict) {
          conflictAudit = this.writeAudit(
            input.showId,
            'HOLD_CONFLICT',
            cleanUserId,
            conflicts.map((c) => c.seatId),
            `${cleanUserId} blocked from holding ${conflicts.map((c) => c.seatId).join(', ')} (already ${conflicts[0].status}).`,
            { ts: now, metadata: { requestedSeats: uniqueSortedIds, conflicts } },
          );
        }
        return {
          error: new BookingError(
            'SEATS_UNAVAILABLE',
            409,
            `Seat(s) no longer available: ${conflicts.map((c) => c.seatId).join(', ')}.`,
            { conflicts },
          ),
        };
      }

      // 5. Create hold + lock seats with optimistic version guard
      const ttlSeconds = input.ttlSeconds
        ? Math.max(1, Math.min(600, Math.floor(input.ttlSeconds)))
        : Number(showRow.hold_ttl_seconds);
      const expiresAt = now + ttlSeconds * 1000;
      const subtotalCents = seatRows.reduce((sum, s) => sum + Number(s.price_cents), 0);
      const feeBps = Number(showRow.service_fee_rate_bps);
      const serviceFeeCents = Math.round((subtotalCents * feeBps) / 10000);
      const totalCents = subtotalCents + serviceFeeCents;
      const holdId = genId('HLD');

      this.ctx.db
        .prepare(`
          INSERT INTO holds (
            id, show_id, user_id, status, subtotal_cents, service_fee_cents, total_cents,
            created_at, expires_at, idempotency_key
          ) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?)
        `)
        .run(
          holdId,
          input.showId,
          cleanUserId,
          subtotalCents,
          serviceFeeCents,
          totalCents,
          now,
          expiresAt,
          input.idempotencyKey ?? null,
        );

      const insertHoldSeat = this.ctx.db.prepare(
        'INSERT INTO hold_seats (hold_id, seat_id, price_cents) VALUES (?, ?, ?)',
      );
      const lockSeat = this.ctx.db.prepare(`
        UPDATE seats
        SET status = 'HELD', hold_id = ?, held_by_user_id = ?, hold_expires_at = ?, version = version + 1
        WHERE id = ? AND status = 'AVAILABLE' AND version = ?
      `);

      for (const s of seatRows) {
        insertHoldSeat.run(holdId, s.id, Number(s.price_cents));
        const upd = lockSeat.run(holdId, cleanUserId, expiresAt, s.id, Number(s.version));
        if (Number(upd.changes) !== 1) {
          // Defense-in-depth: should never trigger under BEGIN IMMEDIATE, guarantees atomicity regardless
          return {
            error: new BookingError(
              'CONCURRENCY_CONFLICT',
              409,
              `Concurrent update detected on seat ${s.id}. Please retry.`,
            ),
          };
        }
      }

      createdAudit = this.writeAudit(
        input.showId,
        'HOLD_CREATED',
        cleanUserId,
        uniqueSortedIds,
        `${cleanUserId} held ${uniqueSortedIds.join(', ')} for ${ttlSeconds}s.`,
        {
          holdId,
          ts: now,
          metadata: { ttlSeconds, expiresAt, totalCents },
        },
      );

      const createdRow = this.ctx.db
        .prepare('SELECT * FROM holds WHERE id = ?')
        .get(holdId) as unknown as RawHoldRow;
      return { hold: this.buildHoldDTO(createdRow) };
    });

    // Post-commit broadcasts
    for (const item of expiredBroadcasts) {
      this.bus.emitAudit(item.audit);
      if (item.seatIds.length > 0) {
        this.bus.emitSeatUpdate({
          showId: item.showId,
          reason: 'HOLD_EXPIRED',
          timestamp: now,
          seats: this.getSeatsByIds(item.seatIds),
          counts: this.getShowCounts(item.showId),
        });
      }
    }

    if (conflictAudit) {
      this.bus.emitAudit(conflictAudit);
    }

    if (txResult.error) {
      throw txResult.error;
    }

    const hold = txResult.hold!;
    if (!isReplay && createdAudit) {
      this.bus.emitAudit(createdAudit);
      this.bus.emitSeatUpdate({
        showId: hold.showId,
        reason: 'HOLD_CREATED',
        timestamp: now,
        seats: hold.seats,
        counts: this.getShowCounts(hold.showId),
      });
    }

    return hold;
  }

  getHold(holdId: string, userId?: string): HoldDTO {
    this.reclaimExpiredHolds();
    const row = this.ctx.db
      .prepare('SELECT * FROM holds WHERE id = ?')
      .get(holdId) as unknown as RawHoldRow | undefined;
    if (!row) {
      throw new BookingError('HOLD_NOT_FOUND', 404, `Hold '${holdId}' was not found.`);
    }
    if (userId && String(row.user_id) !== userId) {
      throw new BookingError('FORBIDDEN', 403, 'This hold belongs to another buyer.');
    }
    return this.buildHoldDTO(row);
  }

  releaseHold(holdId: string, userId: string): HoldDTO {
    const now = this.now();
    let releasedSeatIds: string[] = [];
    let releasedAudit: AuditLogDTO | null = null;

    const txResult = this.ctx.withImmediateTransaction((): { hold?: HoldDTO; error?: BookingError } => {
      const row = this.ctx.db
        .prepare('SELECT * FROM holds WHERE id = ?')
        .get(holdId) as unknown as RawHoldRow | undefined;
      if (!row) {
        return { error: new BookingError('HOLD_NOT_FOUND', 404, `Hold '${holdId}' was not found.`) };
      }
      if (String(row.user_id) !== userId) {
        return { error: new BookingError('FORBIDDEN', 403, 'Only the hold owner can release these seats.') };
      }
      if (row.status === 'CONFIRMED') {
        return { error: new BookingError('HOLD_ALREADY_CONFIRMED', 409, 'Cannot release a paid hold.') };
      }
      if (row.status === 'RELEASED' || row.status === 'EXPIRED') {
        return { hold: this.buildHoldDTO(row) };
      }

      const seats = this.ctx.db
        .prepare("SELECT id FROM seats WHERE hold_id = ? AND status = 'HELD'")
        .all(holdId) as Array<{ id: string }>;
      releasedSeatIds = seats.map((s) => String(s.id));

      this.ctx.db
        .prepare("UPDATE holds SET status = 'RELEASED', released_at = ? WHERE id = ? AND status = 'ACTIVE'")
        .run(now, holdId);

      this.ctx.db
        .prepare(`
          UPDATE seats
          SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
          WHERE hold_id = ? AND status = 'HELD'
        `)
        .run(holdId);

      releasedAudit = this.writeAudit(
        String(row.show_id),
        'HOLD_RELEASED',
        userId,
        releasedSeatIds,
        `${userId} voluntarily released hold ${holdId}.`,
        { holdId, ts: now },
      );

      const updated = this.ctx.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId) as unknown as RawHoldRow;
      return { hold: this.buildHoldDTO(updated) };
    });

    if (txResult.error) throw txResult.error;
    const hold = txResult.hold!;

    if (releasedAudit) {
      this.bus.emitAudit(releasedAudit);
      if (releasedSeatIds.length > 0) {
        this.bus.emitSeatUpdate({
          showId: hold.showId,
          reason: 'HOLD_RELEASED',
          timestamp: now,
          seats: this.getSeatsByIds(releasedSeatIds),
          counts: this.getShowCounts(hold.showId),
        });
      }
    }

    return hold;
  }

  /**
   * Confirms payment for an active hold with strict idempotency and zero-charge-without-seat guarantee.
   *
   * Two-phase design (production best practice):
   *   1. Validate hold & idempotency inside DB txn (no slow I/O under lock)
   *   2. Charge external payment provider OUTSIDE DB lock
   *   3. Finalize seats atomically inside DB txn; if hold expired while payment was in flight,
   *      immediately issue an automatic refund and refuse sale.
   */
  async confirmPayment(input: {
    holdId: string;
    userId: string;
    buyerName: string;
    buyerEmail: string;
    idempotencyKey: string;
    scenario?: PaymentScenario;
  }): Promise<{ order: OrderDTO; hold: HoldDTO; idempotentReplay: boolean }> {
    const cleanUserId = input.userId.trim();
    const cleanKey = input.idempotencyKey.trim();
    const buyerName = input.buyerName.trim() || 'Guest Buyer';
    const buyerEmail = input.buyerEmail.trim() || 'buyer@stagepass.local';
    const scenario: PaymentScenario = input.scenario ?? 'normal';

    if (!cleanKey) {
      throw new BookingError('MISSING_IDEMPOTENCY_KEY', 400, 'An idempotency key is required for payment.');
    }

    // Phase 1: fast replay check & pre-charge validation
    const preflightNow = this.now();
    let expiredAudit: AuditLogDTO | null = null;
    let expiredSeatIds: string[] = [];

    const preflight = this.ctx.withImmediateTransaction((): {
      replayOrder?: OrderDTO;
      replayHold?: HoldDTO;
      holdSnapshot?: RawHoldRow;
      error?: BookingError;
    } => {
      const existingOrder = this.ctx.db
        .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
        .get(cleanKey) as unknown as RawOrderRow | undefined;

      if (existingOrder) {
        if (String(existingOrder.user_id) !== cleanUserId || String(existingOrder.hold_id) !== input.holdId) {
          return {
            error: new BookingError('IDEMPOTENCY_CONFLICT', 409, 'Idempotency key already used for a different order.'),
          };
        }
        const h = this.ctx.db
          .prepare('SELECT * FROM holds WHERE id = ?')
          .get(existingOrder.hold_id) as unknown as RawHoldRow;
        this.writeAudit(
          String(existingOrder.show_id),
          'PAYMENT_IDEMPOTENT_REPLAY',
          cleanUserId,
          [],
          `Returned cached receipt ${existingOrder.id} for retried idempotency key.`,
          { holdId: String(existingOrder.hold_id), orderId: String(existingOrder.id), ts: preflightNow },
        );
        return { replayOrder: this.buildOrderDTO(existingOrder), replayHold: this.buildHoldDTO(h) };
      }

      const holdRow = this.ctx.db
        .prepare('SELECT * FROM holds WHERE id = ?')
        .get(input.holdId) as unknown as RawHoldRow | undefined;

      if (!holdRow) {
        return { error: new BookingError('HOLD_NOT_FOUND', 404, `Hold '${input.holdId}' not found.`) };
      }
      if (String(holdRow.user_id) !== cleanUserId) {
        return { error: new BookingError('FORBIDDEN', 403, 'This hold belongs to another buyer.') };
      }
      if (holdRow.status === 'CONFIRMED') {
        return { error: new BookingError('HOLD_ALREADY_PAID', 409, 'This hold has already been paid.') };
      }
      if (holdRow.status === 'RELEASED') {
        return { error: new BookingError('HOLD_RELEASED', 410, 'This hold was released. You were not charged.') };
      }
      if (holdRow.status === 'EXPIRED' || Number(holdRow.expires_at) <= preflightNow) {
        if (holdRow.status === 'ACTIVE') {
          const sRows = this.ctx.db
            .prepare("SELECT id FROM seats WHERE hold_id = ? AND status = 'HELD'")
            .all(input.holdId) as Array<{ id: string }>;
          expiredSeatIds = sRows.map((s) => String(s.id));
          this.ctx.db
            .prepare("UPDATE holds SET status = 'EXPIRED', released_at = ? WHERE id = ? AND status = 'ACTIVE'")
            .run(preflightNow, input.holdId);
          this.ctx.db
            .prepare(`
              UPDATE seats
              SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
              WHERE hold_id = ? AND status = 'HELD'
            `)
            .run(input.holdId);
        }
        expiredAudit = this.writeAudit(
          String(holdRow.show_id),
          'PAYMENT_REJECTED_EXPIRED',
          cleanUserId,
          expiredSeatIds,
          `Payment blocked for expired hold ${input.holdId}. Card was NOT charged.`,
          { holdId: input.holdId, ts: preflightNow },
        );
        return {
          error: new BookingError(
            'HOLD_EXPIRED',
            410,
            'Your hold expired before checkout completed. Your card was not charged.',
            { charged: false },
          ),
        };
      }

      return { holdSnapshot: holdRow };
    });

    if (expiredAudit) {
      this.bus.emitAudit(expiredAudit);
      if (expiredSeatIds.length > 0) {
        const showId = (expiredAudit as AuditLogDTO).showId;
        this.bus.emitSeatUpdate({
          showId,
          reason: 'HOLD_EXPIRED',
          timestamp: preflightNow,
          seats: this.getSeatsByIds(expiredSeatIds),
          counts: this.getShowCounts(showId),
        });
      }
    }

    if (preflight.error) throw preflight.error;
    if (preflight.replayOrder && preflight.replayHold) {
      return { order: preflight.replayOrder, hold: preflight.replayHold, idempotentReplay: true };
    }

    const holdSnapshot = preflight.holdSnapshot!;
    const paymentRef = genId('PAY');

    // Phase 2: Simulated external payment gateway (outside DB lock!)
    if (scenario === 'decline') {
      const declineAudit = this.writeAudit(
        String(holdSnapshot.show_id),
        'PAYMENT_DECLINED',
        cleanUserId,
        [],
        `Payment declined by issuer for hold ${input.holdId}. Seats remain held until timer expires.`,
        { holdId: input.holdId, metadata: { paymentRef } },
      );
      this.bus.emitAudit(declineAudit);
      throw new BookingError(
        'PAYMENT_DECLINED',
        402,
        'Payment was declined by your bank. Your seats are still held so you can retry.',
        { paymentRef, charged: false },
      );
    }

    if (scenario === 'slow_expire') {
      // Simulate gateway taking longer than the remaining hold TTL, expiring the hold while in flight
      await new Promise((r) => setTimeout(r, 450));
      const expireAt = this.now();
      let didExpire = false;
      let expiredIds: string[] = [];
      let expiredAudit: AuditLogDTO | null = null;

      this.ctx.withImmediateTransaction(() => {
        const h = this.ctx.db
          .prepare('SELECT status FROM holds WHERE id = ?')
          .get(input.holdId) as { status: HoldStatus } | undefined;
        if (h?.status === 'ACTIVE') {
          const sRows = this.ctx.db
            .prepare("SELECT id FROM seats WHERE hold_id = ? AND status = 'HELD'")
            .all(input.holdId) as Array<{ id: string }>;
          expiredIds = sRows.map((s) => String(s.id));

          this.ctx.db
            .prepare("UPDATE holds SET status = 'EXPIRED', expires_at = ?, released_at = ? WHERE id = ? AND status = 'ACTIVE'")
            .run(expireAt - 100, expireAt, input.holdId);
          this.ctx.db
            .prepare(`
              UPDATE seats
              SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
              WHERE hold_id = ? AND status = 'HELD'
            `)
            .run(input.holdId);

          expiredAudit = this.writeAudit(
            String(holdSnapshot.show_id),
            'HOLD_EXPIRED',
            cleanUserId,
            expiredIds,
            `Hold ${input.holdId} expired while payment gateway was processing.`,
            { holdId: input.holdId, ts: expireAt },
          );
          didExpire = true;
        }
      });

      if (didExpire) {
        if (expiredAudit) this.bus.emitAudit(expiredAudit);
        if (expiredIds.length > 0) {
          this.bus.emitSeatUpdate({
            showId: String(holdSnapshot.show_id),
            reason: 'HOLD_EXPIRED',
            timestamp: expireAt,
            seats: this.getSeatsByIds(expiredIds),
            counts: this.getShowCounts(String(holdSnapshot.show_id)),
          });
        }
      }
    }

    // Phase 3: Atomic commit of SOLD state (or automatic refund if hold lapsed during gateway call)
    const settleNow = this.now();
    let finalAudit: AuditLogDTO | null = null;
    let soldSeatIds: string[] = [];
    let isLateReplay = false;

    const finalize = this.ctx.withImmediateTransaction((): {
      order?: OrderDTO;
      hold?: HoldDTO;
      error?: BookingError;
    } => {
      // Double-check idempotency key in case a concurrent duplicate raced Phase 2
      const concurrentOrder = this.ctx.db
        .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
        .get(cleanKey) as unknown as RawOrderRow | undefined;
      if (concurrentOrder) {
        isLateReplay = true;
        const h = this.ctx.db
          .prepare('SELECT * FROM holds WHERE id = ?')
          .get(concurrentOrder.hold_id) as unknown as RawHoldRow;
        return { order: this.buildOrderDTO(concurrentOrder), hold: this.buildHoldDTO(h) };
      }

      const holdRow = this.ctx.db
        .prepare('SELECT * FROM holds WHERE id = ?')
        .get(input.holdId) as unknown as RawHoldRow | undefined;

      const holdSeatRows = this.ctx.db
        .prepare('SELECT seat_id, price_cents FROM hold_seats WHERE hold_id = ? ORDER BY seat_id ASC')
        .all(input.holdId) as Array<{ seat_id: string; price_cents: number }>;
      const seatIds = holdSeatRows.map((r) => String(r.seat_id));

      const stillValid =
        holdRow &&
        holdRow.status === 'ACTIVE' &&
        Number(holdRow.expires_at) > settleNow;

      if (!holdRow || !stillValid) {
        // Automatic compensation / refund — user NEVER pays for a seat they didn't get!
        const refundOrderId = genId('ORD');
        const reason = 'Payment settled after hold expired — charge automatically reversed.';

        if (holdRow && holdRow.status === 'ACTIVE') {
          this.ctx.db
            .prepare("UPDATE holds SET status = 'EXPIRED', released_at = ? WHERE id = ? AND status = 'ACTIVE'")
            .run(settleNow, input.holdId);
          this.ctx.db
            .prepare(`
              UPDATE seats
              SET status = 'AVAILABLE', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, version = version + 1
              WHERE hold_id = ? AND status = 'HELD'
            `)
            .run(input.holdId);
        }

        if (holdRow) {
          this.ctx.db
            .prepare(`
              INSERT INTO orders (
                id, show_id, hold_id, user_id, buyer_name, buyer_email,
                subtotal_cents, service_fee_cents, total_cents, status,
                payment_ref, idempotency_key, failure_reason, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REFUNDED', ?, ?, ?, ?)
            `)
            .run(
              refundOrderId,
              String(holdRow.show_id),
              input.holdId,
              cleanUserId,
              buyerName,
              buyerEmail,
              Number(holdRow.subtotal_cents),
              Number(holdRow.service_fee_cents),
              Number(holdRow.total_cents),
              paymentRef,
              cleanKey,
              reason,
              settleNow,
            );

          finalAudit = this.writeAudit(
            String(holdRow.show_id),
            'AUTO_REFUNDED',
            cleanUserId,
            seatIds,
            `Late payment ${paymentRef} arrived after hold ${input.holdId} expired. Auto-refund ${refundOrderId} issued.`,
            { holdId: input.holdId, orderId: refundOrderId, ts: settleNow, metadata: { paymentRef } },
          );
        }

        return {
          error: new BookingError('HOLD_EXPIRED_REFUNDED', 410, reason, {
            refundOrderId,
            paymentRef,
            refunded: true,
          }),
        };
      }

      // Verify every seat is still exclusively HELD by this holdId
      const placeholders = seatIds.map(() => '?').join(',');
      const seatsNow = this.ctx.db
        .prepare(`SELECT id, status, hold_id, version FROM seats WHERE id IN (${placeholders})`)
        .all(...seatIds) as Array<{ id: string; status: SeatStatus; hold_id: string | null; version: number }>;

      if (seatsNow.length !== seatIds.length || seatsNow.some((s) => s.status !== 'HELD' || s.hold_id !== input.holdId)) {
        return {
          error: new BookingError(
            'SEAT_OWNERSHIP_LOST',
            409,
            'Hold ownership changed before payment could settle. You were not charged.',
            { refunded: true, paymentRef },
          ),
        };
      }

      const orderId = genId('ORD');

      this.ctx.db
        .prepare(`
          INSERT INTO orders (
            id, show_id, hold_id, user_id, buyer_name, buyer_email,
            subtotal_cents, service_fee_cents, total_cents, status,
            payment_ref, idempotency_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAID', ?, ?, ?)
        `)
        .run(
          orderId,
          String(holdRow.show_id),
          input.holdId,
          cleanUserId,
          buyerName,
          buyerEmail,
          Number(holdRow.subtotal_cents),
          Number(holdRow.service_fee_cents),
          Number(holdRow.total_cents),
          paymentRef,
          cleanKey,
          settleNow,
        );

      const insertSold = this.ctx.db.prepare(
        'INSERT INTO sold_seats (seat_id, show_id, order_id, sold_at) VALUES (?, ?, ?, ?)',
      );
      const markSold = this.ctx.db.prepare(`
        UPDATE seats
        SET status = 'SOLD', hold_id = NULL, held_by_user_id = NULL, hold_expires_at = NULL, order_id = ?, version = version + 1
        WHERE id = ? AND status = 'HELD' AND hold_id = ?
      `);

      for (const s of seatsNow) {
        // Hard PRIMARY KEY(seat_id) constraint guarantees zero double-sales
        insertSold.run(s.id, String(holdRow.show_id), orderId, settleNow);
        const upd = markSold.run(orderId, s.id, input.holdId);
        if (Number(upd.changes) !== 1) {
          throw new BookingError('CONCURRENCY_CONFLICT', 409, `Failed to finalize seat ${s.id}.`);
        }
      }

      this.ctx.db
        .prepare("UPDATE holds SET status = 'CONFIRMED', confirmed_at = ?, order_id = ? WHERE id = ? AND status = 'ACTIVE'")
        .run(settleNow, orderId, input.holdId);

      soldSeatIds = seatIds;
      finalAudit = this.writeAudit(
        String(holdRow.show_id),
        'PAYMENT_CONFIRMED',
        cleanUserId,
        seatIds,
        `${buyerName} confirmed ${seatIds.join(', ')} (${orderId}, $${(Number(holdRow.total_cents) / 100).toFixed(2)}).`,
        {
          holdId: input.holdId,
          orderId,
          ts: settleNow,
          metadata: { paymentRef, totalCents: Number(holdRow.total_cents) },
        },
      );

      const orderRow = this.ctx.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as unknown as RawOrderRow;
      const updatedHold = this.ctx.db.prepare('SELECT * FROM holds WHERE id = ?').get(input.holdId) as unknown as RawHoldRow;
      return { order: this.buildOrderDTO(orderRow), hold: this.buildHoldDTO(updatedHold) };
    });

    if (finalAudit) {
      this.bus.emitAudit(finalAudit);
    }

    if (finalize.error) throw finalize.error;

    const order = finalize.order!;
    const hold = finalize.hold!;

    if (!isLateReplay && soldSeatIds.length > 0) {
      this.bus.emitSeatUpdate({
        showId: order.showId,
        reason: 'PAYMENT_CONFIRMED',
        timestamp: settleNow,
        seats: this.getSeatsByIds(soldSeatIds),
        counts: this.getShowCounts(order.showId),
      });
    }

    return { order, hold, idempotentReplay: isLateReplay };
  }

  /**
   * Finds `count` adjacent available seats in the same row, biased toward the center sightline.
   */
  findBestAvailable(showId: string, count: number, tier?: SeatTier): SeatDTO[] {
    this.reclaimExpiredHolds(showId);
    const n = Math.max(1, Math.min(6, Math.floor(count)));

    const rows = tier
      ? (this.ctx.db
          .prepare('SELECT * FROM seats WHERE show_id = ? AND tier = ? ORDER BY row_label ASC, seat_number ASC')
          .all(showId, tier) as unknown as RawSeatRow[])
      : (this.ctx.db
          .prepare('SELECT * FROM seats WHERE show_id = ? ORDER BY row_label ASC, seat_number ASC')
          .all(showId) as unknown as RawSeatRow[]);

    const tierRank: Record<SeatTier, number> = { FLOOR: 0, LOWER: 1, CLUB: 2, BALCONY: 3 };
    const byRow = new Map<string, SeatDTO[]>();
    for (const r of rows) {
      const seat = mapSeat(r);
      const key = `${seat.section}:${seat.rowLabel}`;
      const list = byRow.get(key) ?? [];
      list.push(seat);
      byRow.set(key, list);
    }

    let bestGroup: SeatDTO[] = [];
    let bestScore = Number.POSITIVE_INFINITY;

    for (const group of byRow.values()) {
      group.sort((a, b) => a.seatNumber - b.seatNumber);
      const center = (group.length + 1) / 2;

      for (let i = 0; i <= group.length - n; i++) {
        const slice = group.slice(i, i + n);
        const allFree = slice.every((s) => s.status === 'AVAILABLE');
        const contiguous = slice.every((s, idx) => idx === 0 || s.seatNumber === slice[idx - 1].seatNumber + 1);
        if (!allFree || !contiguous) continue;

        const sliceCenter = slice.reduce((acc, s) => acc + s.seatNumber, 0) / n;
        const centerDist = Math.abs(sliceCenter - center);
        const rowChar = slice[0].rowLabel.charCodeAt(0) - 65;
        const score = tierRank[slice[0].tier] * 100 + rowChar * 10 + centerDist;

        if (score < bestScore) {
          bestScore = score;
          bestGroup = slice;
        }
      }
    }

    return bestGroup;
  }

  listAuditLogs(showId?: string, limit = 80): AuditLogDTO[] {
    const safeLimit = Math.max(1, Math.min(300, Math.floor(limit)));
    const rows = showId
      ? (this.ctx.db
          .prepare('SELECT * FROM audit_log WHERE show_id = ? ORDER BY id DESC LIMIT ?')
          .all(showId, safeLimit) as Array<Record<string, unknown>>)
      : (this.ctx.db
          .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
          .all(safeLimit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r.id),
      seq: Number(r.seq),
      showId: String(r.show_id),
      eventType: String(r.event_type) as AuditEventType,
      actorId: String(r.actor_id),
      holdId: r.hold_id ? String(r.hold_id) : null,
      orderId: r.order_id ? String(r.order_id) : null,
      seatIds: JSON.parse(String(r.seat_ids_json)) as string[],
      summary: String(r.summary),
      metadata: JSON.parse(String(r.metadata_json)) as Record<string, unknown>,
      createdAt: Number(r.created_at),
    }));
  }

  listOrders(showId?: string, userId?: string): OrderDTO[] {
    let rows: RawOrderRow[];
    if (showId && userId) {
      rows = this.ctx.db
        .prepare('SELECT * FROM orders WHERE show_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(showId, userId) as unknown as RawOrderRow[];
    } else if (showId) {
      rows = this.ctx.db
        .prepare('SELECT * FROM orders WHERE show_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(showId) as unknown as RawOrderRow[];
    } else {
      rows = this.ctx.db
        .prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50')
        .all() as unknown as RawOrderRow[];
    }
    return rows.map((r) => this.buildOrderDTO(r));
  }

  /**
   * Mathematically audits the live database to prove zero double-sales,
   * zero orphaned holds, and zero unfulfilled paid orders.
   */
  checkInvariants(): InvariantReport {
    this.reclaimExpiredHolds();
    const now = this.now();

    const doubleSold = this.ctx.db
      .prepare(`
        SELECT COUNT(*) AS cnt FROM (
          SELECT hs.seat_id
          FROM orders o
          JOIN hold_seats hs ON hs.hold_id = o.hold_id
          WHERE o.status = 'PAID'
          GROUP BY hs.seat_id
          HAVING COUNT(DISTINCT o.id) > 1
        )
      `)
      .get() as { cnt: number };

    const orphanedHeld = this.ctx.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM seats s
        LEFT JOIN holds h ON h.id = s.hold_id
        WHERE s.status = 'HELD' AND (h.id IS NULL OR h.status != 'ACTIVE')
      `)
      .get() as { cnt: number };

    const soldWithoutLedger = this.ctx.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM seats s
        LEFT JOIN sold_seats ss ON ss.seat_id = s.id
        WHERE s.status = 'SOLD' AND ss.seat_id IS NULL
      `)
      .get() as { cnt: number };

    const activeExpired = this.ctx.db
      .prepare("SELECT COUNT(*) AS cnt FROM holds WHERE status = 'ACTIVE' AND expires_at <= ?")
      .get(now) as { cnt: number };

    const paidMissingSeats = this.ctx.db
      .prepare(`
        SELECT COUNT(*) AS cnt
        FROM orders o
        JOIN hold_seats hs ON hs.hold_id = o.hold_id
        LEFT JOIN sold_seats ss ON ss.seat_id = hs.seat_id AND ss.order_id = o.id
        WHERE o.status = 'PAID' AND ss.seat_id IS NULL
      `)
      .get() as { cnt: number };

    const totals = this.ctx.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM seats) AS seats,
          (SELECT COUNT(*) FROM seats WHERE status = 'AVAILABLE') AS available,
          (SELECT COUNT(*) FROM seats WHERE status = 'HELD') AS held,
          (SELECT COUNT(*) FROM seats WHERE status = 'SOLD') AS sold,
          (SELECT COUNT(*) FROM holds WHERE status = 'ACTIVE') AS active_holds,
          (SELECT COUNT(*) FROM orders WHERE status = 'PAID') AS paid_orders,
          (SELECT COUNT(*) FROM orders WHERE status = 'REFUNDED') AS refunded_orders
      `)
      .get() as Record<string, number>;

    const report: InvariantReport = {
      checkedAt: now,
      ok:
        Number(doubleSold.cnt) === 0 &&
        Number(orphanedHeld.cnt) === 0 &&
        Number(soldWithoutLedger.cnt) === 0 &&
        Number(activeExpired.cnt) === 0 &&
        Number(paidMissingSeats.cnt) === 0,
      doubleSoldSeats: Number(doubleSold.cnt),
      orphanedHeldSeats: Number(orphanedHeld.cnt),
      soldWithoutLedgerEntry: Number(soldWithoutLedger.cnt),
      activeExpiredHolds: Number(activeExpired.cnt),
      paidOrdersMissingSeats: Number(paidMissingSeats.cnt),
      totals: {
        seats: Number(totals.seats),
        available: Number(totals.available),
        held: Number(totals.held),
        sold: Number(totals.sold),
        activeHolds: Number(totals.active_holds),
        paidOrders: Number(totals.paid_orders),
        refundedOrders: Number(totals.refunded_orders),
      },
    };

    return report;
  }

  resetShow(showId: string): ShowDTO {
    const exists = this.ctx.db.prepare('SELECT id FROM shows WHERE id = ?').get(showId);
    if (!exists) {
      throw new BookingError('SHOW_NOT_FOUND', 404, `Show '${showId}' was not found.`);
    }
    resetShowData(this.ctx.db, showId);
    const audit = this.writeAudit(
      showId,
      'SHOW_RESET',
      'operator',
      [],
      `Show ${showId} reset to opening box-office state.`,
    );
    this.bus.emitAudit(audit);
    const state = this.getShowState(showId);
    this.bus.emitSeatUpdate({
      showId,
      reason: 'SHOW_RESET',
      timestamp: this.now(),
      seats: state.seats,
      counts: {
        totalSeats: state.show.totalSeats,
        availableSeats: state.show.availableSeats,
        heldSeats: state.show.heldSeats,
        soldSeats: state.show.soldSeats,
      },
    });
    return state.show;
  }
}

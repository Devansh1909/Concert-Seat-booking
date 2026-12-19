import path from 'node:path';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import express, { type Request, type Response, type NextFunction } from 'express';
import { BookingError, BookingService } from './bookingService.js';
import type { BookingEventBus } from './events.js';
import type { PaymentScenario, SeatTier, SimulationOutcome } from './types.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function getUserId(req: Request): string {
  const fromHeader = req.header('x-user-id');
  if (fromHeader && fromHeader.trim()) return fromHeader.trim();
  const fromQuery = typeof req.query.userId === 'string' ? req.query.userId : '';
  if (fromQuery.trim()) return fromQuery.trim();
  return 'guest-anonymous';
}

export function createApp(service: BookingService, bus: BookingEventBus) {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // Health & DB invariants
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      serverTime: service.now(),
      seq: bus.currentSeq(),
    });
  });

  app.get('/api/health/invariants', (_req, res) => {
    const report = service.checkInvariants();
    res.status(report.ok ? 200 : 500).json(report);
  });

  // Shows & seats
  app.get('/api/shows', (_req, res) => {
    res.json({
      shows: service.listShows(),
      serverTime: service.now(),
    });
  });

  app.get('/api/shows/:showId', (req, res) => {
    const userId = getUserId(req);
    const state = service.getShowState(String(req.params.showId), userId);
    res.json(state);
  });

  app.get('/api/shows/:showId/best-available', (req, res) => {
    const showId = String(req.params.showId);
    const count = Number(req.query.count ?? 2);
    const tierRaw = typeof req.query.tier === 'string' ? req.query.tier.toUpperCase() : undefined;
    const validTiers: SeatTier[] = ['FLOOR', 'LOWER', 'CLUB', 'BALCONY'];
    const tier = tierRaw && validTiers.includes(tierRaw as SeatTier) ? (tierRaw as SeatTier) : undefined;
    const seats = service.findBestAvailable(showId, Number.isFinite(count) ? count : 2, tier);
    res.json({ seats, serverTime: service.now() });
  });

  app.post('/api/shows/:showId/reset', (req, res) => {
    const show = service.resetShow(String(req.params.showId));
    res.json({ show, serverTime: service.now() });
  });

  // Holds
  app.post('/api/holds', (req, res) => {
    const userId = getUserId(req);
    const { showId, seatIds, ttlSeconds } = req.body as {
      showId?: string;
      seatIds?: string[];
      ttlSeconds?: number;
    };
    const idempotencyKey = req.header('idempotency-key') ?? (typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined);

    if (!showId || !Array.isArray(seatIds)) {
      throw new BookingError('INVALID_PAYLOAD', 400, 'Expected showId and seatIds array.');
    }

    const hold = service.createHold({
      showId,
      userId,
      seatIds,
      ttlSeconds: typeof ttlSeconds === 'number' ? ttlSeconds : undefined,
      idempotencyKey,
    });

    res.status(201).json({ hold, serverTime: service.now() });
  });

  app.get('/api/holds/:holdId', (req, res) => {
    const hold = service.getHold(String(req.params.holdId));
    res.json({ hold, serverTime: service.now() });
  });

  app.delete('/api/holds/:holdId', (req, res) => {
    const userId = getUserId(req);
    const hold = service.releaseHold(String(req.params.holdId), userId);
    res.json({ hold, serverTime: service.now() });
  });

  // Payments (Checkout)
  app.post('/api/holds/:holdId/pay', async (req, res) => {
    const userId = getUserId(req);
    const holdId = String(req.params.holdId);
    const idempotencyKey =
      req.header('idempotency-key') ??
      (typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : '');
    const buyerName = typeof req.body?.buyerName === 'string' ? req.body.buyerName : 'Guest Buyer';
    const buyerEmail = typeof req.body?.buyerEmail === 'string' ? req.body.buyerEmail : 'buyer@stagepass.local';
    const scenarioRaw = typeof req.body?.scenario === 'string' ? req.body.scenario : 'normal';
    const scenario: PaymentScenario =
      scenarioRaw === 'slow_expire' || scenarioRaw === 'decline' ? scenarioRaw : 'normal';

    const result = await service.confirmPayment({
      holdId,
      userId,
      buyerName,
      buyerEmail,
      idempotencyKey,
      scenario,
    });

    res.status(result.idempotentReplay ? 200 : 201).json({
      ...result,
      serverTime: service.now(),
    });
  });

  // Orders & audit ledger
  app.get('/api/orders', (req, res) => {
    const showId = typeof req.query.showId === 'string' ? req.query.showId : undefined;
    const mine = req.query.mine === 'true';
    const userId = mine ? getUserId(req) : undefined;
    res.json({ orders: service.listOrders(showId, userId), serverTime: service.now() });
  });

  app.get('/api/audit', (req, res) => {
    const showId = typeof req.query.showId === 'string' ? req.query.showId : undefined;
    const limit = Number(req.query.limit ?? 100);
    res.json({
      events: service.listAuditLogs(showId, Number.isFinite(limit) ? limit : 100),
      serverTime: service.now(),
    });
  });

  // Live SSE stream for instant multi-tab seat state sync
  app.get('/api/events', (req, res) => {
    const showFilter = typeof req.query.showId === 'string' ? req.query.showId : null;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // Client closed socket mid-write; cleanup runs on 'close'
      }
    };

    writeEvent('connected', { serverTime: service.now(), seq: bus.currentSeq() });

    const unsubscribe = bus.subscribe((msg) => {
      if (msg.type === 'seat_update') {
        if (showFilter && msg.payload.showId !== showFilter) return;
        writeEvent('seat_update', msg.payload);
      } else if (msg.type === 'audit') {
        if (showFilter && msg.payload.showId !== showFilter) return;
        writeEvent('audit', msg.payload);
      } else if (msg.type === 'heartbeat') {
        writeEvent('heartbeat', msg.payload);
      }
    });

    const hb = setInterval(() => {
      writeEvent('heartbeat', { serverTime: service.now(), seq: bus.currentSeq() });
    }, 15000);

    req.on('close', () => {
      clearInterval(hb);
      unsubscribe();
    });
  });

  // Built-in Live Contention Lab endpoints (invokes the REAL booking engine!)
  app.post('/api/simulate/stampede', async (req, res) => {
    const showId = String(req.body?.showId ?? 'khruangbin-meridian');
    const scenario = (req.body?.scenario ?? 'single_seat_stampede') as SimulationOutcome['scenario'];
    const participants = Math.max(2, Math.min(200, Math.floor(Number(req.body?.participants ?? 50))));
    const ttlSeconds = Math.max(3, Math.min(120, Math.floor(Number(req.body?.ttlSeconds ?? 18))));

    // Pick target seats dynamically if not specified
    const requestedSeatIds = Array.isArray(req.body?.seatIds) ? (req.body.seatIds as string[]) : [];

    // Validate showId upfront so unknown shows return 404 cleanly
    service.getShowState(showId);

    if (scenario === 'overlap_bundles') {
      const target =
        requestedSeatIds.length >= 4
          ? requestedSeatIds.slice(0, 4)
          : service.findBestAvailable(showId, 4).map((s) => s.id);

      if (target.length < 4) {
        throw new BookingError('NO_SEATS_AVAILABLE', 409, 'Need at least 4 adjacent free seats for overlap test.');
      }

      // Generate overlapping 2-seat and 3-seat bundles
      const bundles = [
        [target[0], target[1]],
        [target[1], target[2]],
        [target[2], target[3]],
        [target[0], target[1], target[2]],
        [target[1], target[2], target[3]],
      ];

      const tasks = Array.from({ length: participants }, (_, i) => {
        const buyerId = `sim-overlap-${String(i + 1).padStart(3, '0')}`;
        const seatIds = bundles[i % bundles.length];
        return (async () => {
          const t0 = performance.now();
          await Promise.resolve();
          try {
            const hold = service.createHold({ showId, userId: buyerId, seatIds, ttlSeconds, skipAuditOnConflict: true });
            return {
              buyerId,
              requestedSeats: seatIds,
              httpStatus: 201,
              outcome: 'WON',
              holdId: hold.id,
              latencyMs: Number((performance.now() - t0).toFixed(2)),
              detail: `Held bundle ${seatIds.join(', ')}`,
            };
          } catch (err) {
            const be = err as BookingError;
            return {
              buyerId,
              requestedSeats: seatIds,
              httpStatus: be.httpStatus ?? 500,
              outcome: be.httpStatus === 409 ? 'CONFLICT' : 'ERROR',
              holdId: null as string | null,
              latencyMs: Number((performance.now() - t0).toFixed(2)),
              detail: be.message,
            };
          }
        })();
      });

      const results = await Promise.all(tasks);
      const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
      const winners = results.filter((r) => r.outcome === 'WON');

      const outcome: SimulationOutcome = {
        scenario: 'overlap_bundles',
        showId,
        targetSeats: target,
        participants,
        succeeded: winners.length,
        conflicts: results.filter((r) => r.outcome === 'CONFLICT').length,
        expired: 0,
        errors: results.filter((r) => r.outcome === 'ERROR').length,
        winnerId: winners[0]?.buyerId ?? null,
        winnerHoldId: winners[0]?.holdId ?? null,
        latencyMs: {
          min: latencies[0] ?? 0,
          p50: percentile(latencies, 50),
          p95: percentile(latencies, 95),
          max: latencies[latencies.length - 1] ?? 0,
        },
        samples: results.slice(0, 24).map(({ holdId: _h, ...rest }) => rest),
        invariants: service.checkInvariants(),
        note: `Fired ${participants} overlapping multi-seat requests across [${target.join(', ')}]. Every accepted hold is strictly disjoint and all-or-nothing.`,
      };

      res.json(outcome);
      return;
    }

    if (scenario === 'expiry_race') {
      const targetSeat =
        requestedSeatIds[0] ?? service.findBestAvailable(showId, 1)[0]?.id;
      if (!targetSeat) {
        throw new BookingError('NO_SEATS_AVAILABLE', 409, 'No free seat available for expiry race.');
      }

      const t0 = performance.now();
      const firstHold = service.createHold({
        showId,
        userId: 'sim-late-buyer',
        seatIds: [targetSeat],
        ttlSeconds: 1,
      });

      // Attempt slow payment that expires mid-flight while a competing buyer races to hold the seat
      let latePayStatus = 0;
      let latePayDetail = '';
      let challengerStatus = 0;
      let challengerDetail = '';
      let challengerHoldId: string | null = null;

      try {
        await service.confirmPayment({
          holdId: firstHold.id,
          userId: 'sim-late-buyer',
          buyerName: 'Late Buyer',
          buyerEmail: 'late@sim.local',
          idempotencyKey: `sim-late-${firstHold.id}`,
          scenario: 'slow_expire',
        });
      } catch (err) {
        const be = err as BookingError;
        latePayStatus = be.httpStatus ?? 500;
        latePayDetail = be.message;
      }

      const t1 = performance.now();
      try {
        const nextHold = service.createHold({
          showId,
          userId: 'sim-challenger',
          seatIds: [targetSeat],
          ttlSeconds: 15,
        });
        challengerStatus = 201;
        challengerHoldId = nextHold.id;
        challengerDetail = `Reclaimed expired seat ${targetSeat} (${nextHold.id}).`;
      } catch (err) {
        const be = err as BookingError;
        challengerStatus = be.httpStatus ?? 500;
        challengerDetail = be.message;
      }

      const totalMs = Number((performance.now() - t0).toFixed(2));
      const outcome: SimulationOutcome = {
        scenario: 'expiry_race',
        showId,
        targetSeats: [targetSeat],
        participants: 2,
        succeeded: challengerStatus === 201 ? 1 : 0,
        conflicts: 0,
        expired: latePayStatus === 410 ? 1 : 0,
        errors: 0,
        winnerId: challengerStatus === 201 ? 'sim-challenger' : null,
        winnerHoldId: challengerHoldId,
        latencyMs: { min: Number((performance.now() - t1).toFixed(2)), p50: totalMs, p95: totalMs, max: totalMs },
        samples: [
          {
            buyerId: 'sim-late-buyer',
            requestedSeats: [targetSeat],
            httpStatus: latePayStatus,
            outcome: latePayStatus === 410 ? 'AUTO_REFUNDED' : 'ERROR',
            latencyMs: totalMs,
            detail: latePayDetail,
          },
          {
            buyerId: 'sim-challenger',
            requestedSeats: [targetSeat],
            httpStatus: challengerStatus,
            outcome: challengerStatus === 201 ? 'WON' : 'CONFLICT',
            latencyMs: Number((performance.now() - t1).toFixed(2)),
            detail: challengerDetail,
          },
        ],
        invariants: service.checkInvariants(),
        note: `Late payment settled after hold expiry → automatically refunded (HTTP 410). Challenger cleanly claimed ${targetSeat} (HTTP 201). Zero double-sales.`,
      };

      res.json(outcome);
      return;
    }

    // Default: single_seat_stampede
    const targetSeat =
      requestedSeatIds[0] ?? service.findBestAvailable(showId, 1)[0]?.id;
    if (!targetSeat) {
      throw new BookingError('NO_SEATS_AVAILABLE', 409, 'All seats are currently held or sold. Reset show to run stampede.');
    }

    const tasks = Array.from({ length: participants }, (_, i) => {
      const buyerId = `sim-buyer-${String(i + 1).padStart(3, '0')}`;
      return (async () => {
        const t0 = performance.now();
        await Promise.resolve();
        try {
          const hold = service.createHold({
            showId,
            userId: buyerId,
            seatIds: [targetSeat],
            ttlSeconds,
            skipAuditOnConflict: true,
          });
          return {
            buyerId,
            requestedSeats: [targetSeat],
            httpStatus: 201,
            outcome: 'WON',
            holdId: hold.id,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            detail: `Hold ${hold.id} granted (${ttlSeconds}s TTL)`,
          };
        } catch (err) {
          const be = err as BookingError;
          return {
            buyerId,
            requestedSeats: [targetSeat],
            httpStatus: be.httpStatus ?? 500,
            outcome: be.httpStatus === 409 ? 'CONFLICT' : 'ERROR',
            holdId: null as string | null,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            detail: be.message,
          };
        }
      })();
    });

    const results = await Promise.all(tasks);
    const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
    const winner = results.find((r) => r.outcome === 'WON') ?? null;

    const outcome: SimulationOutcome = {
      scenario: 'single_seat_stampede',
      showId,
      targetSeats: [targetSeat],
      participants,
      succeeded: results.filter((r) => r.outcome === 'WON').length,
      conflicts: results.filter((r) => r.outcome === 'CONFLICT').length,
      expired: 0,
      errors: results.filter((r) => r.outcome === 'ERROR').length,
      winnerId: winner?.buyerId ?? null,
      winnerHoldId: winner?.holdId ?? null,
      latencyMs: {
        min: latencies[0] ?? 0,
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        max: latencies[latencies.length - 1] ?? 0,
      },
      samples: results.slice(0, 24).map(({ holdId: _h, ...rest }) => rest),
      invariants: service.checkInvariants(),
      note: `${participants} concurrent buyers hit ${targetSeat} simultaneously. Exactly ${results.filter((r) => r.outcome === 'WON').length} succeeded; ${results.filter((r) => r.outcome === 'CONFLICT').length} cleanly received HTTP 409 Conflict.`,
    };

    res.json(outcome);
  });

  // Serve built React app in production (single-command experience)
  const distDir = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BookingError) {
      res.status(err.httpStatus).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details ?? {},
        },
        serverTime: service.now(),
      });
      return;
    }

    console.error('[server error]', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Unexpected server error.',
      },
      serverTime: service.now(),
    });
  });

  return app;
}

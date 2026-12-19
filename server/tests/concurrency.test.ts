import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { BookingEventBus } from '../src/events.js';
import { BookingError, BookingService } from '../src/bookingService.js';
import { createApp } from '../src/app.js';

function createTempDbPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stagepass-${name}-`));
  return path.join(dir, 'test.db');
}

function cleanupDbPath(dbPath: string): void {
  try {
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  } catch {
    // ignore cleanup error on Windows
  }
}

test('50 concurrent HTTP buyers racing for the exact same seat produce exactly 1 winner and 49 conflicts', async () => {
  const dbPath = createTempDbPath('stampede');
  const ctx = openDatabase(dbPath);
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus);
  const app = createApp(service, bus);
  const server = app.listen(0);
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const targetSeat = 'FL-A01';
    const requests = Array.from({ length: 50 }, (_, i) =>
      fetch(`${baseUrl}/api/holds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': `buyer-${i + 1}`,
        },
        body: JSON.stringify({
          showId: 'khruangbin-meridian',
          seatIds: [targetSeat],
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json() })),
    );

    const results = await Promise.all(requests);
    const winners = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${winners.length}`);
    assert.equal(conflicts.length, 49, `Expected 49 conflicts, got ${conflicts.length}`);

    const invariants = service.checkInvariants();
    assert.equal(invariants.ok, true);
    assert.equal(invariants.doubleSoldSeats, 0);
  } finally {
    server.close();
    ctx.db.close();
    cleanupDbPath(dbPath);
  }
});

test('Overlapping multi-seat holds are strictly atomic (no partial holds, disjoint winners)', () => {
  const ctx = openDatabase(':memory:');
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus);

  try {
    // FL-A01, FL-A02 are adjacent & free; FL-A05..FL-A09 are free
    const bundles = [
      ['FL-A05', 'FL-A06'],
      ['FL-A06', 'FL-A07'],
      ['FL-A07', 'FL-A08'],
      ['FL-A05', 'FL-A06', 'FL-A07'],
      ['FL-A06', 'FL-A07', 'FL-A08'],
    ];

    const claimedSeats = new Set<string>();
    const winners: string[][] = [];

    for (let i = 0; i < 40; i++) {
      const requested = bundles[i % bundles.length];
      try {
        const hold = service.createHold({
          showId: 'khruangbin-meridian',
          userId: `overlap-${i}`,
          seatIds: requested,
        });
        assert.equal(hold.seatIds.length, requested.length, 'Hold must be all-or-nothing');
        for (const s of hold.seatIds) {
          assert.equal(claimedSeats.has(s), false, `Seat ${s} was double-held!`);
          claimedSeats.add(s);
        }
        winners.push(hold.seatIds);
      } catch (err) {
        assert.ok(err instanceof BookingError);
        assert.equal(err.httpStatus, 409);
      }
    }

    assert.ok(winners.length >= 1);
    assert.equal(service.checkInvariants().ok, true);
  } finally {
    ctx.db.close();
  }
});

test('Expired hold automatically returns seat to sale, blocks late payment with zero charge, and lets another buyer win', async () => {
  let fakeNow = 1_700_000_000_000;
  const ctx = openDatabase(':memory:');
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus, () => fakeNow);

  try {
    const holdA = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'alice',
      seatIds: ['FL-A06'],
      ttlSeconds: 30,
    });
    assert.equal(holdA.status, 'ACTIVE');

    // Bob tries while Alice's hold is active -> 409
    assert.throws(
      () => service.createHold({ showId: 'khruangbin-meridian', userId: 'bob', seatIds: ['FL-A06'] }),
      (err: unknown) => err instanceof BookingError && err.httpStatus === 409,
    );

    // Advance clock past TTL
    fakeNow += 31_000;

    // Alice tries to pay late -> rejected 410 with charged=false
    await assert.rejects(
      () =>
        service.confirmPayment({
          holdId: holdA.id,
          userId: 'alice',
          buyerName: 'Alice',
          buyerEmail: 'alice@example.com',
          idempotencyKey: 'pay-alice-late',
        }),
      (err: unknown) => err instanceof BookingError && err.httpStatus === 410 && err.code === 'HOLD_EXPIRED',
    );

    // Bob now grabs FL-A06 and completes payment
    const holdB = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'bob',
      seatIds: ['FL-A06'],
      ttlSeconds: 60,
    });
    const receipt = await service.confirmPayment({
      holdId: holdB.id,
      userId: 'bob',
      buyerName: 'Bob',
      buyerEmail: 'bob@example.com',
      idempotencyKey: 'pay-bob-1',
    });

    assert.equal(receipt.order.status, 'PAID');
    assert.deepEqual(receipt.order.seatIds, ['FL-A06']);
    assert.equal(service.checkInvariants().ok, true);
  } finally {
    ctx.db.close();
  }
});

test('Slow payment settling after hold expiration triggers automatic refund and keeps zero double-sales', async () => {
  const ctx = openDatabase(':memory:');
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus);

  try {
    const hold = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'alice',
      seatIds: ['FL-A07'],
      ttlSeconds: 60,
    });

    await assert.rejects(
      () =>
        service.confirmPayment({
          holdId: hold.id,
          userId: 'alice',
          buyerName: 'Alice',
          buyerEmail: 'alice@example.com',
          idempotencyKey: 'pay-slow-expire-1',
          scenario: 'slow_expire',
        }),
      (err: unknown) =>
        err instanceof BookingError &&
        err.httpStatus === 410 &&
        err.code === 'HOLD_EXPIRED_REFUNDED' &&
        err.details?.refunded === true,
    );

    const state = service.getShowState('khruangbin-meridian');
    const seat = state.seats.find((s) => s.id === 'FL-A07')!;
    assert.equal(seat.status, 'AVAILABLE', 'Seat must be back on sale after expiry refund');

    const orders = service.listOrders('khruangbin-meridian', 'alice');
    assert.equal(orders.length, 1);
    assert.equal(orders[0].status, 'REFUNDED');
    assert.equal(service.checkInvariants().ok, true);
  } finally {
    ctx.db.close();
  }
});

test('Declined card keeps seats held so buyer can retry; concurrent identical idempotency key charges exactly once', async () => {
  const ctx = openDatabase(':memory:');
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus);

  try {
    const hold = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'charlie',
      seatIds: ['FL-A08', 'FL-A09'],
      ttlSeconds: 120,
    });

    // First attempt declined
    await assert.rejects(
      () =>
        service.confirmPayment({
          holdId: hold.id,
          userId: 'charlie',
          buyerName: 'Charlie',
          buyerEmail: 'charlie@example.com',
          idempotencyKey: 'pay-decline-1',
          scenario: 'decline',
        }),
      (err: unknown) => err instanceof BookingError && err.httpStatus === 402,
    );

    // Seats still held by charlie
    const heldAfterDecline = service.getHold(hold.id);
    assert.equal(heldAfterDecline.status, 'ACTIVE');

    // Retry with same idempotency key fired 10x in parallel
    const idemKey = 'pay-charlie-final';
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.confirmPayment({
          holdId: hold.id,
          userId: 'charlie',
          buyerName: 'Charlie',
          buyerEmail: 'charlie@example.com',
          idempotencyKey: idemKey,
          scenario: 'normal',
        }),
      ),
    );

    const uniqueOrderIds = new Set(results.map((r) => r.order.id));
    assert.equal(uniqueOrderIds.size, 1, 'All idempotent retries must map to the exact same order');
    assert.equal(service.listOrders('khruangbin-meridian', 'charlie').length, 1);
    assert.equal(service.checkInvariants().ok, true);
  } finally {
    ctx.db.close();
  }
});

test('Early release frees seats immediately and sold_seats PRIMARY KEY blocks duplicate sales at DB layer', async () => {
  const ctx = openDatabase(':memory:');
  const bus = new BookingEventBus();
  const service = new BookingService(ctx, bus);

  try {
    const hold = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'dana',
      seatIds: ['FL-B01'],
      ttlSeconds: 120,
    });

    const released = service.releaseHold(hold.id, 'dana');
    assert.equal(released.status, 'RELEASED');

    const seat = service.getShowState('khruangbin-meridian').seats.find((s) => s.id === 'FL-B01')!;
    assert.equal(seat.status, 'AVAILABLE');

    // Complete a legitimate sale
    const h2 = service.createHold({
      showId: 'khruangbin-meridian',
      userId: 'evan',
      seatIds: ['FL-B01'],
      ttlSeconds: 120,
    });
    const receipt = await service.confirmPayment({
      holdId: h2.id,
      userId: 'evan',
      buyerName: 'Evan',
      buyerEmail: 'evan@example.com',
      idempotencyKey: 'evan-pay-1',
    });

    // Attempt raw SQL bypass directly into sold_seats -> MUST throw UNIQUE/PRIMARY KEY constraint violation
    assert.throws(() => {
      ctx.db
        .prepare('INSERT INTO sold_seats (seat_id, show_id, order_id, sold_at) VALUES (?, ?, ?, ?)')
        .run('FL-B01', 'khruangbin-meridian', receipt.order.id, Date.now());
    }, /UNIQUE|PRIMARY KEY|constraint/i);

    assert.equal(service.checkInvariants().ok, true);
  } finally {
    ctx.db.close();
  }
});

test('Confirmed bookings persist across database close and reopen', async () => {
  const dbPath = createTempDbPath('persist');
  const ctx1 = openDatabase(dbPath);
  const service1 = new BookingService(ctx1, new BookingEventBus());
  const hold = service1.createHold({ showId: 'khruangbin-meridian', userId: 'frank', seatIds: ['FL-A12'] });
  const receipt = await service1.confirmPayment({
    holdId: hold.id,
    userId: 'frank',
    buyerName: 'Frank',
    buyerEmail: 'frank@example.com',
    idempotencyKey: 'frank-persist-1',
  });
  ctx1.db.close();

  const ctx2 = openDatabase(dbPath);
  const service2 = new BookingService(ctx2, new BookingEventBus());
  try {
    const seat = service2.getShowState('khruangbin-meridian').seats.find((s) => s.id === 'FL-A12')!;
    assert.equal(seat.status, 'SOLD');
    assert.equal(seat.orderId, receipt.order.id);
    assert.equal(service2.checkInvariants().ok, true);
  } finally {
    ctx2.db.close();
    cleanupDbPath(dbPath);
  }
});

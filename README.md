# Stagepass — High-Concurrency Concert Seat Booking

A primary box-office seat booking system built for extreme contention: **atomic all-or-nothing seat holds**, **self-expiring reservations**, **idempotent payments with automatic refund on late settlement**, **database-enforced zero double-sales**, and **real-time Server-Sent Events (SSE)** synchronization.

---

## Design Note — Scaling to 50,000 Seats & 500,000 Users in 10 Minutes

* **Absorb the thundering herd at the edge with a virtual waiting room.** At 500,000 arrivals in 10 minutes (~833 req/s average, 5,000–20,000+ req/s burst on drop), serve the static venue layout and read-only seat maps from a CDN/edge cache with short TTLs and rate-limit traffic behind a token-bucket waiting room (Redis sorted-set queue issuing short-lived signed admission tokens). Only ~2,000–5,000 admitted buyers actively hit the write path at a time — keeping core booking latency sub-100ms instead of melting the database.
* **Separate hot-path seat locking from durable source-of-truth commits.** Shard the 50,000 seats by `(show_id, section_id)` (10–25 sections/partitions) and perform fast conditional holds in Redis using atomic Lua scripts (`SET seat:{id} {holdId} NX EX {ttl}`) or directly via sharded PostgreSQL row locks (`SELECT ... FROM seats WHERE id = ANY($1) ORDER BY id FOR UPDATE NOWAIT`). Sorting requested seat IDs canonically eliminates deadlocks across multi-seat holds; failing fast on contention returns `409 Conflict` immediately rather than piling up locked connections.
* **Guarantee zero double-sales at the database layer, never only in app code.** Treat PostgreSQL as the single source of truth with a hard `UNIQUE (seat_id)` / `PRIMARY KEY (seat_id)` constraint on `sold_seats`, a unique partial index limiting one `PAID` order per hold, and monotonic `version` fencing on every seat state transition. Even if a Redis node restarts or an application bug drops a guard check, the storage engine physically rejects a second sale of the same seat.
* **Decouple external payment calls from database locks and guarantee nobody pays for a lost seat.** Execute a strict three-phase checkout: (1) validate the hold and `Idempotency-Key` inside a short DB transaction, (2) charge the payment provider (Stripe/Adyen) *outside* any DB lock so slow gateways never block inventory, and (3) finalize seats inside a second atomic transaction guarded by `hold.status = 'ACTIVE' AND expires_at > now()`. If the hold lapsed while payment was in flight, immediately trigger an automated refund via an outbox worker so no buyer is ever charged for a seat they did not receive.
* **Pair lazy inline expiry with an indexed background reaper & delayed queue.** Every read, hold, and payment check treats `expires_at <= server_now` as expired immediately (correctness never depends on timer precision). A background worker driven by a Redis ZSET / delayed Kafka topic (plus a partial index `WHERE status = 'ACTIVE'`) reclaims expired holds in batches within ~1 second and publishes diffs back to readers.
* **Push delta updates over fan-out pub/sub, never poll full 50k maps.** After a DB commit succeeds, publish compact `{seatId, status, version}` deltas to Redis Pub/Sub or Kafka; regional WebSocket/SSE gateway nodes broadcast only to clients viewing that `show_id` (optionally scoped by section/zoom level). Clients enforce `incoming.version >= local.version` so out-of-order messages never regress UI state, and fall back to a CDN-cached snapshot + sequence cursor on reconnect.

---

## Architecture Overview (Working Project)

This repository runs as a single self-contained Node.js process with zero external database setup required, using **Node 24's built-in `node:sqlite`** in `WAL` mode with `synchronous = FULL` and `BEGIN IMMEDIATE` write transactions.

```mermaid
flowchart LR
    UI["React 19 + Vite UI\n(Curved SVG Seat Map)"] -->|"REST + Idempotency-Key"| API["Express 5 API"]
    UI <-->|"SSE Live Seat Deltas"| BUS["In-Process Event Bus"]
    API --> SVC["BookingService\n(ACID State Machine)"]
    REAPER["1s Background Reaper\n(Partial Expiry Index)"] --> SVC
    SVC -->|"BEGIN IMMEDIATE"| DB[("SQLite (WAL + FULL)\nsold_seats PRIMARY KEY")]
    SVC -.->|"Post-Commit Only"| BUS
```

### Core Correctness Invariants

| Invariant | How It Is Enforced |
| --- | --- |
| **A seat can never be sold twice** | `sold_seats` table has `PRIMARY KEY (seat_id)` plus conditional `UPDATE seats ... WHERE status = 'HELD' AND hold_id = ?`. |
| **Multi-seat holds are all-or-nothing** | Single `BEGIN IMMEDIATE` transaction sorts `seatIds` canonically; any single conflict rolls back the whole hold with `409 SEATS_UNAVAILABLE`. |
| **Holds expire automatically** | Two layers: (1) lazy inline reclamation on every read/hold/pay, and (2) 1-second background reaper hitting partial index `idx_holds_active_expiry`. |
| **Nobody pays for a seat they do not get** | Three-phase checkout runs payment I/O outside the DB lock; if hold lapses before commit, payment is rejected (`410`) or an `AUTO_REFUNDED` order record is issued. |
| **Safe payment retries** | Unique `idempotency_key` on `orders` (and `holds`); concurrent retries with the same key return the exact same receipt and charge once. |
| **No stale overwrites in UI** | Every seat row carries a monotonic `version`; SSE updates are emitted strictly post-commit and ignored client-side if `incoming.version < local.version`. |
| **Durable persistence** | `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, and `PRAGMA foreign_keys = ON`. Verified across close/reopen. |

---

## Features

1. **Interactive Curved Amphitheater Seat Map** — Real polar-projected arena SVG with stage arc, acoustic aisle breaks, section pricing filters, scroll-zoom & drag-pan, hover sightline tooltip with live hold countdown, and "Best Available" adjacent seat picker.
2. **Perforated Ticket Checkout Rail** — Server-clock-synchronized countdown timer, early hold release, optional payment edge-case test modes (*normal*, *slow gateway expires mid-payment → auto-refund*, *card decline → hold preserved*), and a confirmed e-ticket pass with barcode.
3. **Multi-Buyer Profile Switcher** — Flip between *Alex Rivera*, *Maya Lin*, and *Devon Patel* in the top bar (or open two tabs side-by-side) to watch live SSE seat locking, hold conflicts, and instant expiry reclamation.
4. **Live Contention Lab** — Run real concurrent stress scenarios right in the browser (*Single-Seat Stampede*, *Overlapping Multi-Seat Bundles*, *Expiry & Late-Payment Race*) with HTTP status histogram, `min`/`p50`/`p95`/`max` latency telemetry, and live database invariant checks.
5. **Audit Ledger** — Real-time streaming record of every hold, conflict, expiry, payment, decline, and auto-refund, filterable by event type and exportable as JSON.

---

## Getting Started

### Prerequisites
* **Node.js >= 22.5.0** (uses built-in `node:sqlite`; tested on Node `v24.16.0`)

### Install & Run

```bash
npm install

# Development (API + SSE on :3000, Vite UI on :5173 with /api proxy)
npm run dev
```

Open `http://localhost:5173` in your browser.

### Production Build (Single Port)

```bash
npm run build
npm start
```

Open `http://localhost:3000` (Express serves both the API/SSE endpoints and the built SPA).

### Run Automated Concurrency & Invariant Tests

```bash
npm test
```

Test coverage in [`server/tests/concurrency.test.ts`](server/tests/concurrency.test.ts):
1. **50 concurrent HTTP buyers** racing for the exact same seat → exactly `1` wins (`201`), `49` receive `409 Conflict`.
2. **Overlapping multi-seat bundles** → strictly atomic, zero partial holds, strictly disjoint winners.
3. **Expired hold handoff** → deterministic clock advance reclaims seat, blocks late payment with `410` (zero charge), lets rival buyer succeed.
4. **Slow gateway expiry race** → simulates payment settling after hold lapse → `410 HOLD_EXPIRED_REFUNDED`, records `REFUNDED` order, returns seat to sale.
5. **Card decline + concurrent idempotent retry** → decline keeps seats held; 10 parallel retries with the same `Idempotency-Key` produce exactly 1 order.
6. **Early release + raw SQL double-sale guard** → confirms `sold_seats` `PRIMARY KEY` blocks duplicate inserts even if app logic is bypassed.
7. **Persistence across DB close & reopen** → verified on a real on-disk SQLite database.

### Type Check

```bash
npm run typecheck
```

---

## API Reference

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness probe, server timestamp, event sequence number |
| `GET` | `/api/health/invariants` | Live SQL audit verifying zero double-sales, orphans, or unfulfilled paid orders |
| `GET` | `/api/shows` | List shows with live available/held/sold counts |
| `GET` | `/api/shows/:showId` | Full seat map, counts, and caller's active hold (`x-user-id` header) |
| `GET` | `/api/shows/:showId/best-available?count=2&tier=LOWER` | Finds adjacent center-biased free seats |
| `POST` | `/api/shows/:showId/reset` | Resets show to opening box-office state (demo convenience) |
| `POST` | `/api/holds` | Atomically hold seats (`{ showId, seatIds, ttlSeconds? }`, optional `Idempotency-Key`) |
| `GET` | `/api/holds/:holdId` | Fetch hold status (reclaims inline if expired) |
| `DELETE` | `/api/holds/:holdId` | Voluntarily release an active hold early |
| `POST` | `/api/holds/:holdId/pay` | Confirm payment (`Idempotency-Key`, `{ buyerName, buyerEmail, scenario? }`) |
| `GET` | `/api/orders?showId=...` | List paid & refunded orders |
| `GET` | `/api/audit?showId=...&limit=100` | Chronological immutable audit log |
| `GET` | `/api/events?showId=...` | Server-Sent Events stream (`connected`, `seat_update`, `audit`, `heartbeat`) |
| `POST` | `/api/simulate/stampede` | Runs live server-side contention scenarios (`single_seat_stampede`, `overlap_bundles`, `expiry_race`) |

---

## Project Structure

```
server/
  src/
    db.ts              # SQLite WAL schema, hard constraints, indexes, seed data
    bookingService.ts  # ACID hold/expiry/payment/refund engine & invariant checker
    events.ts          # In-process monotonic event bus for SSE fan-out
    app.ts             # Express 5 REST API, SSE stream, contention simulator
    index.ts           # Server entrypoint + 1s background hold reaper
  tests/
    concurrency.test.ts
src/
  api.ts               # Typed fetch client, server-clock offset sync, SSE listener
  index.css            # Hand-crafted editorial box-office design system
  components/
    TopBar.tsx         # Navigation, live sync indicator, buyer profile switcher
    SeatMap.tsx        # Curved amphitheater SVG blueprint with zoom/pan/tooltip
    CheckoutRail.tsx   # Perforated ticket stub checkout, countdown & e-ticket pass
    ContentionLab.tsx  # Live stress simulator + HTTP histogram + invariant panel
    AuditLedger.tsx    # Real-time filterable audit table + JSON export
  App.tsx
```

---

## Trade-offs & Production Next Steps

* **Single-node SQLite → Sharded PostgreSQL + Redis**: SQLite `BEGIN IMMEDIATE` gives rock-solid single-writer serializability with zero external setup for evaluation. Moving to multiple API nodes means swapping the repository layer to PostgreSQL (partitioned by `show_id`), adding a Redis waiting room/lock layer, and fanning SSE/WebSockets across nodes via Redis Pub/Sub or Kafka.
* **Simulated Payments → Real PSP + Outbox**: The demo simulates gateway approval, card decline, and slow-settlement auto-refunds. In production, wire `confirmPayment` to Stripe PaymentIntents with signed webhooks and a transactional outbox table for guaranteed refund retries.

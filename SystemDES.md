# Stagepass — System Design & Interview Guide (`SystemDES.md`)

A plain-English guide to **everything inside this project** so you can explain the design, code, edge cases, and scaling plan clearly and confidently in an interview.

---

## 1. Your 30-Second Elevator Pitch

> "I built **Stagepass**, a high-concurrency concert seat booking system. When thousands of people try to grab the same concert seat at the same moment, the system guarantees three things: **a seat can never be sold twice**, **unpaid holds automatically go back on sale**, and **nobody ever pays for a seat they don't get**. It uses atomic SQLite transactions with database-level uniqueness constraints, a three-phase idempotent payment flow, real-time Server-Sent Events (SSE), a live Contention Lab to stress-test races, and an editorial box-office UI."

---

## 2. The Problem (In Simple Words)

Selling concert tickets is tricky because everyone arrives at once and fights over the best seats. There are **3 golden rules**:

1. **No double-booking:** If 50 people click seat `FL-A01` at the exact same millisecond, **exactly 1** gets it and **49** are politely told it's taken.
2. **Self-healing holds:** When you pick seats, they're held for **2 minutes** while you pay. If you walk away or close the tab, those seats must **automatically go back on sale**.
3. **Never charge for a lost seat:** If your payment takes too long and your hold expires while the bank is processing, you **must not** be charged without getting the seat (or you must be automatically refunded).

---

## 3. How the Whole System Fits Together

```mermaid
flowchart LR
    U["User Browser\n(React 19 + Curved SVG Map)"] -->|"REST API\n(fetch + Idempotency-Key)"| A["Express 5 Server\n(server/src/app.ts)"]
    U <--|"Live SSE Stream\n(/api/events)"| E["Event Bus\n(server/src/events.ts)"]
    A --> S["Booking Engine\n(server/src/bookingService.ts)"]
    R["Background Reaper\n(runs every 1 second)"] --> S
    S -->|"ACID Transactions\n(BEGIN IMMEDIATE)"| DB[("SQLite DB\nWAL + FULL durability")]
    S -.->|"Only AFTER DB COMMIT"| E
```

**Why this setup?**
- **Zero extra infra to run:** Node.js 24 includes built-in `node:sqlite`, so anyone evaluating the project runs `npm install && npm run build && npm start` — no Docker, Postgres, or Redis setup needed.
- **Still real database rigor:** Even though it's SQLite, it uses **real ACID transactions**, **WAL mode**, **foreign keys**, **partial indexes**, and **hard `PRIMARY KEY` / `UNIQUE` constraints**.
- **Single port in production:** Express serves both the backend `/api/*` routes and the compiled React app from `dist/`.

---

## 4. Seat Lifecycle (State Machine)

Every seat can only be in **one of 3 states**:

```mermaid
stateDiagram-v2
    [*] --> AVAILABLE
    AVAILABLE --> HELD: User creates hold (atomic lock)
    HELD --> AVAILABLE: Hold expires (TTL) or user releases early
    HELD --> SOLD: Payment succeeds before expiry
    SOLD --> [*]
```

Every time a seat changes state, its **`version` number increases by 1** (`0 → 1 → 2 → ...`). This protects against stale updates overwriting fresh data (called **version fencing**).

---

## 5. Database Tables (In Plain English)

Defined in [`server/src/db.ts`](server/src/db.ts):

| Table | What It Stores | Why It Matters |
| --- | --- | --- |
| `shows` | Concert details, hold timer (`120s`), max seats per hold (`6`), service fee (`8%`) | Keeps business rules configurable per event |
| `seats` | Every seat, its price/tier, current status (`AVAILABLE`/`HELD`/`SOLD`), who holds it, `hold_expires_at`, and `version` | Fast seat map reads and safe optimistic version checks |
| `holds` | Each reservation: owner, `ACTIVE`/`CONFIRMED`/`EXPIRED`/`RELEASED`, timestamps, `idempotency_key` | Tracks hold lifetime and powers the 1-second reaper |
| `hold_seats` | Snapshot of which seats belong to which hold and their locked price | Prevents price tampering between hold and checkout |
| `orders` | Every payment attempt: `PAID` or `REFUNDED`, buyer info, `payment_ref`, unique `idempotency_key` | Prevents double-charging on retries; keeps refund history |
| **`sold_seats`** | **One row per sold seat (`PRIMARY KEY (seat_id)`)** | **The unbreakable safety net.** Even if application code had a bug, the database physically blocks selling the same seat twice. |
| `audit_log` | Append-only history of every hold, conflict, expiry, payment, decline, and refund | Full traceability, debugging, and live Audit Ledger UI |

### Key Database Settings & Indexes
- **`PRAGMA journal_mode = WAL;`**: Reads don't block writes and writes don't block reads.
- **`PRAGMA synchronous = FULL;`**: Every committed sale survives a sudden power loss or crash.
- **`PRAGMA foreign_keys = ON;`**: Keeps relational links strictly consistent.
- **Partial index `idx_holds_active_expiry ON holds(expires_at) WHERE status = 'ACTIVE'`**: The background reaper only scans *currently active* holds, never millions of old expired/confirmed rows.
- **Unique partial index `idx_orders_one_paid_per_hold`**: Physically forbids two `PAID` orders for the same hold.

---

## 6. The 6 Hard Problems & How We Solved Them

### A. "50 people click the exact same seat at the same moment"
- Every hold runs inside **`BEGIN IMMEDIATE`**, which tells SQLite: *"Give me the write lock upfront before I read anything."*
- It checks the seat's status, verifies `status === 'AVAILABLE'`, and updates it with a double-check guard:
  `WHERE id = ? AND status = 'AVAILABLE' AND version = ?`
- **Result:** Request #1 gets `201 Created`. Requests #2–#50 immediately see the seat is `HELD` and get `409 Conflict`. Zero race conditions.

### B. "Two people pick overlapping bundles (`[A, B]` and `[B, C]`)"
- **All-or-nothing:** A multi-seat hold runs in **one single transaction**. If *any* seat in the bundle is taken, the entire transaction rolls back — you never end up holding just half your group's seats.
- **Deadlock prevention:** Before locking, we **sort seat IDs alphabetically** (`[A, B, C]`). In multi-row locking databases like PostgreSQL, if everyone locks rows in the same sorted order, two requests can never deadlock waiting for each other.

### C. "Holds must expire automatically — what if the timer lags?"
We use **two layers** so correctness never depends on a single timer:
1. **Lazy inline expiry:** Every time *anyone* reads a show, creates a hold, or pays, the backend immediately checks `expires_at <= now()` and reclaims expired holds right inside that transaction.
2. **Proactive background reaper:** A `setInterval` in [`server/src/index.ts`](server/src/index.ts) runs every **1 second**, finds expired `ACTIVE` holds using our partial index, releases the seats, logs `HOLD_EXPIRED`, and pushes a live SSE update so everyone watching the map sees the seat pop back open instantly.

### D. "Nobody should ever pay for a seat they don't get"
Checkout uses a **3-phase flow** (the real industry pattern):
1. **Phase 1 — Pre-check (short DB transaction):** Verify the `idempotency_key` wasn't already processed, the hold belongs to this user, it's `ACTIVE`, and `expires_at > now()`. If already expired, reject with `410 HOLD_EXPIRED` and **never touch the bank**.
2. **Phase 2 — Payment Gateway (outside the DB lock!):** We *never* hold a database lock while waiting on Stripe/Adyen. If the card is declined (`402`), the seats **stay held** so the buyer can retry another card.
3. **Phase 3 — Atomic Finalize (short DB transaction):** Re-check that the hold is *still* `ACTIVE` and hasn't expired during the payment call:
   - If valid → insert into `orders` (`PAID`), insert into `sold_seats`, mark seats `SOLD`, mark hold `CONFIRMED`, write audit log.
   - If the hold expired mid-flight (`slow_expire` simulation) → insert an `orders` row with status **`REFUNDED`**, log **`AUTO_REFUNDED`**, return `410 HOLD_EXPIRED_REFUNDED`, and leave the seat free for sale.

### E. "What if the user double-clicks 'Pay' or their Wi-Fi drops and retries?"
- Every checkout sends a unique **`Idempotency-Key`** header.
- The `orders` table enforces `idempotency_key UNIQUE`.
- If the same key arrives 10 times in parallel (even mid-flight!), the database creates **exactly 1 order**, charges once, and returns the exact same cached receipt (`200 OK`) to every retry.
- If a card is *declined*, the frontend generates a fresh `Idempotency-Key` so the buyer can retry with a new payment attempt.

### F. "How does every open tab update in real time without lagging?"
- We use **Server-Sent Events (SSE)** at `GET /api/events?showId=...` instead of polling the server every second.
- Events are emitted **strictly AFTER the database `COMMIT` succeeds** — so no user ever sees a "ghost" seat change that actually rolled back.
- Each seat update carries its monotonic `version`. Clients ignore any update where `incoming.version < local.version`, so out-of-order network packets can never roll the UI backward.
- Audit sequence numbers (`seq`) initialize from `MAX(seq)` in SQLite on server restart so sequence numbers stay strictly monotonic across restarts.
- Writes to SSE sockets are guarded (`!res.writableEnded && !res.destroyed` + `try/catch`) so a closed tab never crashes the server.

---

## 7. Quick Map of Every File

### Backend (`server/`)
| File | Easy Description |
| --- | --- |
| `server/src/db.ts` | Opens SQLite (`WAL` + `FULL`), creates tables/constraints/indexes, seeds 2 concerts (*Khruangbin* 200 seats, *Nils Frahm* 142 seats), and handles `resetShowData`. |
| `server/src/bookingService.ts` | The brain of the app: holds, lazy/proactive expiry, early release, 3-phase payment + auto-refund, best-adjacent seat finder, audit logger, and SQL invariant checker. |
| `server/src/events.ts` | Simple in-process pub/sub event bus with monotonic `seq` numbers for SSE broadcasts. |
| `server/src/app.ts` | Express 5 REST API routes, SSE `/api/events` stream, built-in Contention Lab simulator endpoints, centralized error handler, and static frontend serving. |
| `server/src/index.ts` | Starts the DB, seeds `seq` from `audit_log`, starts Express, runs the 1s hold reaper, and handles clean `SIGINT`/`SIGTERM` shutdown. |
| `server/src/types.ts` | Shared TypeScript interfaces for seats, holds, orders, audit entries, and invariants. |
| `server/tests/concurrency.test.ts` | 7 automated tests (using Node's built-in `node:test`) proving 50-way races, overlapping bundles, expiry handoff, auto-refund, decline+retry idempotency, raw SQL double-sale prevention, and persistence across DB restarts. |

### Frontend (`src/`)
| File | Easy Description |
| --- | --- |
| `src/api.ts` | Typed `fetch` wrapper, **server clock offset sync** (so a user's wrong laptop clock can't fake a countdown timer), SSE subscriber, and money/time formatters. |
| `src/App.tsx` | Holds live state, listens to SSE deltas, prevents stale responses on rapid show switches (`loadRequestIdRef`), handles hold expiry ticks, and coordinates all 3 tabs. |
| `src/components/TopBar.tsx` | Navigation (`Seat Map` / `Contention Lab` / `Audit Ledger`), live SSE status dot, and **Buyer Profile Switcher** (*Alex Rivera*, *Maya Lin*, *Devon Patel*) to test multi-user races in one tab. |
| `src/components/SeatMap.tsx` | Curved polar-projected SVG amphitheater with stage arc, aisle breaks, hatch patterns for colorblind clarity, tier filters, "Best 2" quick-pick, non-passive scroll zoom, 1:1 cursor drag pan, invisible `22×21` hit boxes, and live sightline tooltips. |
| `src/components/CheckoutRail.tsx` | Physical perforated ticket-stub checkout sidebar: seat picker → active hold with live countdown & gateway test modes → confirmed e-ticket pass with barcode. |
| `src/components/ContentionLab.tsx` | Live stress-test UI: fires 10–150 real concurrent requests into the engine and displays HTTP status histogram, `min`/`p50`/`p95`/`max` latency, sample responses, and live DB invariant verification. |
| `src/components/AuditLedger.tsx` | Real-time streaming event table with filter pills for every event type and one-click JSON export. |
| `src/index.css` | Hand-crafted editorial design system (`#F6F3EC` warm paper, `#141310` ink, `#C93B22` vermilion accent, `Instrument Serif` + `DM Sans` + `JetBrains Mono`). |

---

## 8. API Endpoints (Quick Reference)

| Method & Path | What It Does |
| --- | --- |
| `GET /api/health` | Basic server check, server timestamp, and current event sequence |
| `GET /api/health/invariants` | Runs live SQL checks verifying `0` double-sold, `0` orphaned holds, `0` missing ledger rows |
| `GET /api/shows` | Lists shows with live available / held / sold counts |
| `GET /api/shows/:showId` | Full seat map + caller's active hold (`x-user-id` header) |
| `GET /api/shows/:showId/best-available` | Finds `count` adjacent free seats closest to center stage |
| `POST /api/shows/:showId/reset` | Resets a show back to opening box-office state (404 if unknown) |
| `POST /api/holds` | Atomically holds requested seats (`201` on win, `409` on conflict) |
| `GET /api/holds/:holdId` | Gets hold state (triggers lazy expiry if overdue) |
| `DELETE /api/holds/:holdId` | Releases an active hold early so seats return immediately |
| `POST /api/holds/:holdId/pay` | Confirms payment with `Idempotency-Key` (`normal`, `decline`, `slow_expire`) |
| `GET /api/orders` | Lists paid & refunded orders |
| `GET /api/audit` | Lists chronological audit events |
| `GET /api/events` | Live SSE stream (`connected`, `seat_update`, `audit`, `heartbeat`) |
| `POST /api/simulate/stampede` | Runs real concurrent tests (`single_seat_stampede`, `overlap_bundles`, `expiry_race`) |

---

## 9. How This Scales to 50,000 Seats & 500,000 Users in 10 Minutes

If the interviewer asks *"SQLite works for a single machine — how do you scale this to a huge stadium drop?"*, walk through these **5 steps**:

1. **Virtual Waiting Room at the edge (smooth the burst):**
   - 500,000 users in 10 minutes = ~833 arrivals/sec average, but often **10,000–20,000 req/sec** in the first 30 seconds.
   - Put a CDN + Redis sorted-set queue in front. Users wait smoothly in line and get a short-lived signed admission token. Only ~2,000–5,000 active buyers hit the booking API at once.
2. **Shard by `(show_id, section_id)` (split contention):**
   - Instead of one global lock for 50,000 seats, split the arena into 10–25 sections (partitions). People fighting for Balcony seats never block people booking Floor Pit.
3. **Move SQLite → PostgreSQL + Redis:**
   - Replace `BEGIN IMMEDIATE` with PostgreSQL `SELECT ... FROM seats WHERE id = ANY($1) ORDER BY id FOR UPDATE NOWAIT` (fast fail → `409`) or Redis atomic Lua locks (`SET seat:{id} {holdId} NX EX {ttl}`) backed by PostgreSQL as the final source of truth with the exact same `sold_seats PRIMARY KEY (seat_id)` guard.
4. **Real Payment Provider + Outbox Pattern:**
   - Wire Phase 2 to Stripe/Adyen PaymentIntents + signed webhooks. If a late webhook arrives after hold expiry, write an automatic refund job to a transactional **outbox table** so a background worker guarantees the refund retries until it succeeds.
5. **Fan-Out Real-Time Deltas with Pub/Sub:**
   - Instead of an in-process `EventEmitter`, publish tiny `{seatId, status, version}` deltas to Redis Pub/Sub or Kafka. Multiple WebSocket/SSE gateway nodes broadcast updates only to users looking at that specific show/section. Serve initial read-only venue snapshots from CDN cache.

---

## 10. Real Bugs Found & Fixed (Great Interview Stories!)

Interviewers love hearing concrete debugging stories. Here are real bugs caught and fixed in this project:

1. **SVG Seat Teleport Bug:** Hovering over a seat made it jump to `(0, 0)` in the top-left corner because CSS `.seat-node:hover { transform: scale(1.2); }` overrode the SVG presentation attribute `transform="translate(x, y) rotate(deg)"`. Fixed by removing CSS `transform` from SVG nodes and using an inner hover halo ring + transparent `22×21` hit box.
2. **React StrictMode Suppressed Toast:** Computing `stolenSeats` inside a `setSeats(prev => ...)` updater caused React 19 StrictMode to miss the "Seat just taken" warning toast. Fixed by computing it outside the updater using `seatsRef`.
3. **Audit `seq` Reset After Server Restart:** `BookingEventBus` started `seq` at `0` in memory, causing duplicate sequence numbers after a restart. Fixed by initializing `seq` from `MAX(seq)` in SQLite on boot.
4. **Stale SSE Event on `slow_expire`:** If a hold had already been released or expired during the simulated payment delay, the code still broadcast a `HOLD_EXPIRED` event. Fixed with a `didExpire` flag inside the transaction so events only fire on real state transitions.
5. **Passive Wheel & 1:1 Panning:** Replaced React's passive `onWheel` with a native `{ passive: false }` listener to eliminate console warnings, and scaled pointer drag deltas by `1000 / svgRect.width` so panning matches mouse movement 1:1 at every screen size.

---

## 11. Top 10 Interview Questions & Short Confident Answers

1. **Why not just use a JavaScript `Set` or in-memory object?**
   Because it loses everything on restart, can't enforce relational constraints, and doesn't mirror real production databases. SQLite WAL gives real ACID transactions, durability, constraints, and `node:test` verification without external setup.
2. **What guarantees a seat can never be sold twice?**
   Three layers together: `BEGIN IMMEDIATE` serialization, conditional `UPDATE ... WHERE status = 'HELD' AND hold_id = ?`, and the hard **`PRIMARY KEY (seat_id)`** constraint on `sold_seats` in the database itself.
3. **Why don't you hold the database lock while calling Stripe/the bank?**
   External HTTP calls can take 500ms–10s or time out. Holding a DB lock during network I/O would stall *every other buyer* in the queue. That's why checkout is 3 phases: validate → call bank outside lock → atomic finalize or auto-refund.
4. **How do you handle a user whose laptop clock is 5 minutes fast or slow?**
   The server is the single source of truth for expiry (`expires_at`). Every API response and SSE heartbeat returns `serverTime`, and the frontend computes a clock offset (`serverClockOffsetMs`) so the displayed countdown matches the server.
5. **What prevents deadlocks when people hold multiple seats?**
   We deduplicate and sort `seatIds` alphabetically before acquiring locks (`FL-A01`, `FL-A02`, `FL-A03`). And in SQLite, `BEGIN IMMEDIATE` acquires a single write lock upfront.
6. **What happens if the server crashes right after a hold expires?**
   When the server restarts, the very next read, hold, payment, or 1-second reaper tick immediately reclaims all holds where `status = 'ACTIVE' AND expires_at <= now()`.
7. **Why SSE instead of WebSockets?**
   The client only needs *one-way* live updates from the server (seat status & audit stream). Actions (hold, release, pay) work cleanly over normal HTTP REST with standard status codes (`201`, `409`, `410`) and `Idempotency-Key` headers. SSE is simpler, HTTP-native, and auto-reconnects out of the box.
8. **How do you verify your system actually handles concurrency?**
   I built both an automated test suite (`npm test` — 7 tests including 50 concurrent HTTP requests hitting one seat, overlapping bundles, slow-payment auto-refund, and 10x concurrent idempotent payment retries) AND an interactive **Contention Lab** right inside the web app.
9. **What's the biggest trade-off in this implementation?**
   Using single-node SQLite trades horizontal multi-writer scale for zero-setup simplicity and rock-solid serializability. In production, the repository layer swaps cleanly to sharded PostgreSQL + Redis while keeping the exact same state machine and constraints.
10. **What if the payment succeeded at the bank, but our server crashed before replying to the user?**
    When the user retries with the same `Idempotency-Key`, the server checks `orders.idempotency_key` and returns the exact confirmed receipt (`200 OK`) without charging again. In production, Stripe webhooks + a transactional outbox close the gap even if the browser never retries.

export type SeatStatus = 'AVAILABLE' | 'HELD' | 'SOLD';
export type SeatTier = 'FLOOR' | 'LOWER' | 'CLUB' | 'BALCONY';
export type HoldStatus = 'ACTIVE' | 'CONFIRMED' | 'EXPIRED' | 'RELEASED';
export type OrderStatus = 'PAID' | 'REFUNDED' | 'REJECTED';

export type PaymentScenario = 'normal' | 'slow_expire' | 'decline';

export interface ShowDTO {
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
  serviceFeeRateBps: number; // basis points (e.g. 800 = 8%)
  totalSeats: number;
  availableSeats: number;
  heldSeats: number;
  soldSeats: number;
  minPriceCents: number;
  maxPriceCents: number;
}

export interface SeatDTO {
  id: string;
  showId: string;
  section: string;
  sectionLabel: string;
  rowLabel: string;
  seatNumber: number;
  tier: SeatTier;
  priceCents: number;
  sightlineNote: string;
  status: SeatStatus;
  holdId: string | null;
  heldByUserId: string | null;
  holdExpiresAt: number | null;
  orderId: string | null;
  version: number;
}

export interface HoldDTO {
  id: string;
  showId: string;
  userId: string;
  status: HoldStatus;
  seatIds: string[];
  seats: SeatDTO[];
  subtotalCents: number;
  serviceFeeCents: number;
  totalCents: number;
  createdAt: number;
  expiresAt: number;
  releasedAt: number | null;
  confirmedAt: number | null;
  orderId: string | null;
}

export interface OrderDTO {
  id: string;
  showId: string;
  holdId: string;
  userId: string;
  buyerName: string;
  buyerEmail: string;
  seatIds: string[];
  subtotalCents: number;
  serviceFeeCents: number;
  totalCents: number;
  status: OrderStatus;
  paymentRef: string;
  idempotencyKey: string;
  createdAt: number;
  failureReason: string | null;
}

export type AuditEventType =
  | 'HOLD_CREATED'
  | 'HOLD_CONFLICT'
  | 'HOLD_RELEASED'
  | 'HOLD_EXPIRED'
  | 'PAYMENT_CONFIRMED'
  | 'PAYMENT_IDEMPOTENT_REPLAY'
  | 'PAYMENT_REJECTED_EXPIRED'
  | 'PAYMENT_DECLINED'
  | 'AUTO_REFUNDED'
  | 'SIMULATION_RUN'
  | 'SHOW_RESET';

export interface AuditLogDTO {
  id: number;
  seq: number;
  showId: string;
  eventType: AuditEventType;
  actorId: string;
  holdId: string | null;
  orderId: string | null;
  seatIds: string[];
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface InvariantReport {
  checkedAt: number;
  ok: boolean;
  doubleSoldSeats: number;
  orphanedHeldSeats: number;
  soldWithoutLedgerEntry: number;
  activeExpiredHolds: number;
  paidOrdersMissingSeats: number;
  totals: {
    seats: number;
    available: number;
    held: number;
    sold: number;
    activeHolds: number;
    paidOrders: number;
    refundedOrders: number;
  };
}

export interface SeatUpdateEvent {
  seq: number;
  showId: string;
  reason: 'HOLD_CREATED' | 'HOLD_RELEASED' | 'HOLD_EXPIRED' | 'PAYMENT_CONFIRMED' | 'SHOW_RESET';
  timestamp: number;
  seats: SeatDTO[];
  counts: {
    totalSeats: number;
    availableSeats: number;
    heldSeats: number;
    soldSeats: number;
  };
}

export interface SimulationOutcome {
  scenario: 'single_seat_stampede' | 'overlap_bundles' | 'expiry_race';
  showId: string;
  targetSeats: string[];
  participants: number;
  succeeded: number;
  conflicts: number;
  expired: number;
  errors: number;
  winnerId: string | null;
  winnerHoldId: string | null;
  latencyMs: {
    min: number;
    p50: number;
    p95: number;
    max: number;
  };
  samples: Array<{
    buyerId: string;
    requestedSeats: string[];
    httpStatus: number;
    outcome: string;
    latencyMs: number;
    detail: string;
  }>;
  invariants: InvariantReport;
  note: string;
}

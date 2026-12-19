import type {
  AuditLogDTO,
  HoldDTO,
  InvariantReport,
  OrderDTO,
  PaymentScenario,
  SeatDTO,
  SeatTier,
  SeatUpdateEvent,
  ShowDTO,
  SimulationOutcome,
} from './types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let serverClockOffsetMs = 0;

export function syncedNow(): number {
  return Date.now() + serverClockOffsetMs;
}

function updateClock(serverTime?: unknown): void {
  if (typeof serverTime === 'number' && Number.isFinite(serverTime)) {
    serverClockOffsetMs = serverTime - Date.now();
  }
}

async function request<T>(
  path: string,
  options: RequestInit & { userId?: string; idempotencyKey?: string } = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.userId) {
    headers.set('x-user-id', options.userId);
  }
  if (options.idempotencyKey) {
    headers.set('Idempotency-Key', options.idempotencyKey);
  }

  const res = await fetch(path, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  updateClock(data.serverTime);

  if (!res.ok) {
    const errObj = (data.error ?? {}) as {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
    };
    throw new ApiError(
      res.status,
      errObj.code ?? 'REQUEST_FAILED',
      errObj.message ?? `Request failed (${res.status})`,
      errObj.details ?? {},
    );
  }

  return data as T;
}

export const api = {
  listShows: () => request<{ shows: ShowDTO[]; serverTime: number }>('/api/shows'),

  getShowState: (showId: string, userId: string) =>
    request<{
      show: ShowDTO;
      seats: SeatDTO[];
      activeHold: HoldDTO | null;
      serverTime: number;
      seq: number;
    }>(`/api/shows/${encodeURIComponent(showId)}`, { userId }),

  findBestAvailable: (showId: string, count: number, tier?: SeatTier) => {
    const qs = new URLSearchParams({ count: String(count) });
    if (tier) qs.set('tier', tier);
    return request<{ seats: SeatDTO[]; serverTime: number }>(
      `/api/shows/${encodeURIComponent(showId)}/best-available?${qs.toString()}`,
    );
  },

  createHold: (showId: string, seatIds: string[], userId: string, idempotencyKey?: string) =>
    request<{ hold: HoldDTO; serverTime: number }>('/api/holds', {
      method: 'POST',
      userId,
      idempotencyKey,
      body: JSON.stringify({ showId, seatIds }),
    }),

  releaseHold: (holdId: string, userId: string) =>
    request<{ hold: HoldDTO; serverTime: number }>(`/api/holds/${encodeURIComponent(holdId)}`, {
      method: 'DELETE',
      userId,
    }),

  confirmPayment: (params: {
    holdId: string;
    userId: string;
    buyerName: string;
    buyerEmail: string;
    idempotencyKey: string;
    scenario: PaymentScenario;
  }) =>
    request<{ order: OrderDTO; hold: HoldDTO; idempotentReplay: boolean; serverTime: number }>(
      `/api/holds/${encodeURIComponent(params.holdId)}/pay`,
      {
        method: 'POST',
        userId: params.userId,
        idempotencyKey: params.idempotencyKey,
        body: JSON.stringify({
          buyerName: params.buyerName,
          buyerEmail: params.buyerEmail,
          idempotencyKey: params.idempotencyKey,
          scenario: params.scenario,
        }),
      },
    ),

  listOrders: (showId: string, userId?: string) => {
    const qs = new URLSearchParams({ showId });
    if (userId) qs.set('mine', 'true');
    return request<{ orders: OrderDTO[] }>(`/api/orders?${qs.toString()}`, { userId });
  },

  listAudit: (showId: string, limit = 120) =>
    request<{ events: AuditLogDTO[] }>(`/api/audit?showId=${encodeURIComponent(showId)}&limit=${limit}`),

  checkInvariants: () => request<InvariantReport>('/api/health/invariants'),

  runSimulation: (params: {
    showId: string;
    scenario: SimulationOutcome['scenario'];
    participants: number;
    seatIds?: string[];
    ttlSeconds?: number;
  }) =>
    request<SimulationOutcome>('/api/simulate/stampede', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  resetShow: (showId: string) =>
    request<{ show: ShowDTO }>(`/api/shows/${encodeURIComponent(showId)}/reset`, {
      method: 'POST',
    }),
};

export function subscribeToShowEvents(
  showId: string,
  handlers: {
    onConnectionChange?: (connected: boolean) => void;
    onSeatUpdate?: (event: SeatUpdateEvent) => void;
    onAudit?: (entry: AuditLogDTO) => void;
  },
): () => void {
  const es = new EventSource(`/api/events?showId=${encodeURIComponent(showId)}`);

  es.addEventListener('connected', (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data) as { serverTime?: number };
      updateClock(data.serverTime);
    } catch {
      // ignore
    }
    handlers.onConnectionChange?.(true);
  });

  es.addEventListener('seat_update', (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data) as SeatUpdateEvent;
      updateClock(data.timestamp);
      handlers.onSeatUpdate?.(data);
    } catch {
      // ignore
    }
  });

  es.addEventListener('audit', (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data) as AuditLogDTO;
      handlers.onAudit?.(data);
    } catch {
      // ignore
    }
  });

  es.addEventListener('heartbeat', (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data) as { serverTime?: number };
      updateClock(data.serverTime);
      handlers.onConnectionChange?.(true);
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    handlers.onConnectionChange?.(false);
  };

  return () => {
    es.close();
  };
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatShowDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

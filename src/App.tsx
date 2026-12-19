import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, Clock, MapPin } from 'lucide-react';
import { ApiError, api, formatShowDate, subscribeToShowEvents, syncedNow } from './api';
import type {
  AuditLogDTO,
  BuyerProfile,
  HoldDTO,
  OrderDTO,
  PaymentScenario,
  SeatDTO,
  SeatTier,
  ShowDTO,
  ToastMessage,
} from './types';
import { TopBar, type ActiveTab } from './components/TopBar';
import { SeatMap } from './components/SeatMap';
import { CheckoutRail } from './components/CheckoutRail';
import { ContentionLab } from './components/ContentionLab';
import { AuditLedger } from './components/AuditLedger';
import { ToastStack } from './components/ToastStack';

const PROFILES: BuyerProfile[] = [
  { id: 'buyer-alex', label: 'Alex Rivera', email: 'alex.rivera@example.com' },
  { id: 'buyer-maya', label: 'Maya Lin', email: 'maya.lin@example.com' },
  { id: 'buyer-devon', label: 'Devon Patel', email: 'devon.patel@example.com' },
];

function makeIdempotencyKey(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('book');
  const [shows, setShows] = useState<ShowDTO[]>([]);
  const [activeShowId, setActiveShowId] = useState<string>('');
  const [show, setShow] = useState<ShowDTO | null>(null);
  const [seats, setSeats] = useState<SeatDTO[]>([]);
  const [activeHold, setActiveHold] = useState<HoldDTO | null>(null);
  const [confirmedOrder, setConfirmedOrder] = useState<OrderDTO | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [tierFilter, setTierFilter] = useState<SeatTier | 'ALL'>('ALL');
  const [profileId, setProfileId] = useState<string>(PROFILES[0].id);
  const [buyerName, setBuyerName] = useState<string>(PROFILES[0].label);
  const [buyerEmail, setBuyerEmail] = useState<string>(PROFILES[0].email);
  const [scenario, setScenario] = useState<PaymentScenario>('normal');
  const [auditEvents, setAuditEvents] = useState<AuditLogDTO[]>([]);
  const [connected, setConnected] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [recentlyChangedIds, setRecentlyChangedIds] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState<number>(() => syncedNow());

  const payIdempotencyKeyRef = useRef<string>(makeIdempotencyKey('pay'));
  const activeHoldRef = useRef<HoldDTO | null>(null);
  const selectedIdsRef = useRef<string[]>([]);
  const profileIdRef = useRef<string>(profileId);
  const seatsRef = useRef<SeatDTO[]>([]);
  const loadRequestIdRef = useRef<number>(0);

  activeHoldRef.current = activeHold;
  selectedIdsRef.current = selectedIds;
  profileIdRef.current = profileId;
  seatsRef.current = seats;

  const activeProfile = useMemo(
    () => PROFILES.find((p) => p.id === profileId) ?? PROFILES[0],
    [profileId],
  );

  const pushToast = useCallback((toast: Omit<ToastMessage, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Server-synchronized 250ms clock tick for crisp countdown timers
  useEffect(() => {
    const id = setInterval(() => {
      const t = syncedNow();
      setNowMs(t);
      const hold = activeHoldRef.current;
      if (hold && hold.status === 'ACTIVE' && hold.expiresAt <= t) {
        setActiveHold(null);
        setErrorMessage('Your hold expired before checkout completed. Those seats have returned to sale — your card was not charged.');
        pushToast({
          tone: 'warning',
          title: 'Hold expired',
          body: 'Seats returned to sale. You were not charged.',
        });
      }
    }, 250);
    return () => clearInterval(id);
  }, [pushToast]);

  // Initial show catalog load
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.listShows();
        if (cancelled) return;
        setShows(res.shows);
        if (res.shows.length > 0) {
          setActiveShowId(res.shows[0].id);
        }
      } catch (err) {
        pushToast({
          tone: 'error',
          title: 'Unable to reach booking server',
          body: err instanceof Error ? err.message : 'Check that the backend API is running.',
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pushToast]);

  const loadShowState = useCallback(async (showId: string, userId: string) => {
    const reqId = ++loadRequestIdRef.current;
    const [state, auditRes] = await Promise.all([
      api.getShowState(showId, userId),
      api.listAudit(showId, 120),
    ]);
    // Ignore stale responses if the user switched show or buyer profile while in flight
    if (reqId !== loadRequestIdRef.current) return;

    setShow(state.show);
    setSeats(state.seats);
    setActiveHold(state.activeHold);
    setAuditEvents(auditRes.events);
    setShows((prev) => prev.map((s) => (s.id === state.show.id ? state.show : s)));
    // Drop any unheld selected seat that is no longer available
    const availIds = new Set(state.seats.filter((s) => s.status === 'AVAILABLE').map((s) => s.id));
    setSelectedIds((prev) => prev.filter((id) => availIds.has(id)));
  }, []);

  // Load full state when show or buyer profile changes
  useEffect(() => {
    if (!activeShowId) return;
    setSelectedIds([]);
    setConfirmedOrder(null);
    setErrorMessage(null);
    void loadShowState(activeShowId, profileId).catch((err) => {
      pushToast({
        tone: 'error',
        title: 'Failed to load show',
        body: err instanceof Error ? err.message : 'Please refresh.',
      });
    });
  }, [activeShowId, profileId, loadShowState, pushToast]);

  // Subscribe to live Server-Sent Events stream for active show
  useEffect(() => {
    if (!activeShowId) return;
    const unsubscribe = subscribeToShowEvents(activeShowId, {
      onConnectionChange: (isOnline) => setConnected(isOnline),
      onSeatUpdate: (event) => {
        // Compute stolen seats outside setSeats so React StrictMode double-invokes never suppress the toast
        const ts = Date.now();
        const changedMap: Record<string, number> = {};
        const patchById = new Map(event.seats.map((s) => [s.id, s]));
        const currentById = new Map(seatsRef.current.map((s) => [s.id, s]));
        const stolenSeats: string[] = [];

        for (const incoming of event.seats) {
          const existing = currentById.get(incoming.id);
          if (existing && incoming.version < existing.version) continue;
          changedMap[incoming.id] = ts;
          if (
            selectedIdsRef.current.includes(incoming.id) &&
            incoming.status !== 'AVAILABLE' &&
            incoming.heldByUserId !== profileIdRef.current
          ) {
            stolenSeats.push(incoming.id);
          }
        }

        setSeats((prev) =>
          prev.map((seat) => {
            const incoming = patchById.get(seat.id);
            if (!incoming) return seat;
            if (incoming.version < seat.version) return seat;
            return incoming;
          }),
        );

        setRecentlyChangedIds((prev) => ({ ...prev, ...changedMap }));
        setTimeout(() => {
          setRecentlyChangedIds((prev) => {
            const next = { ...prev };
            for (const key of Object.keys(changedMap)) {
              if (next[key] === ts) delete next[key];
            }
            return next;
          });
        }, 950);

        if (stolenSeats.length > 0) {
          setSelectedIds((prev) => prev.filter((id) => !stolenSeats.includes(id)));
          pushToast({
            tone: 'warning',
            title: `Seat${stolenSeats.length > 1 ? 's' : ''} just taken`,
            body: `${stolenSeats.join(', ')} grabbed by another buyer.`,
          });
        }

        // Update show counts live
        setShow((prev) => (prev && prev.id === event.showId ? { ...prev, ...event.counts } : prev));
        setShows((prev) =>
          prev.map((s) => (s.id === event.showId ? { ...s, ...event.counts } : s)),
        );

        // If our active hold expired or got wiped by reset, clear it cleanly
        const currentHold = activeHoldRef.current;
        if (
          currentHold &&
          (event.reason === 'SHOW_RESET' ||
            (event.reason === 'HOLD_EXPIRED' &&
              event.seats.some((s) => currentHold.seatIds.includes(s.id))))
        ) {
          setActiveHold(null);
          if (event.reason === 'SHOW_RESET') {
            setErrorMessage(null);
          }
        }
      },
      onAudit: (entry) => {
        setAuditEvents((prev) => {
          if (prev.some((e) => e.id === entry.id)) return prev;
          return [entry, ...prev].slice(0, 150);
        });
      },
    });

    return () => {
      unsubscribe();
    };
  }, [activeShowId, pushToast]);

  // Escape clears unheld seat selection
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedIds.length > 0 && !activeHold) {
        setSelectedIds([]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedIds.length, activeHold]);

  const handleProfileChange = (nextId: string) => {
    const found = PROFILES.find((p) => p.id === nextId);
    if (!found) return;
    setProfileId(found.id);
    setBuyerName(found.label);
    setBuyerEmail(found.email);
    setScenario('normal');
    payIdempotencyKeyRef.current = makeIdempotencyKey('pay');
    pushToast({
      tone: 'info',
      title: `Switched session to ${found.label}`,
      body: 'Try selecting or contending for seats held by another profile.',
    });
  };

  const handleSeatClick = (seat: SeatDTO) => {
    if (activeHold) {
      pushToast({
        tone: 'info',
        title: 'Finish or release your current hold first',
        body: `Seats ${activeHold.seatIds.join(', ')} are currently reserved.`,
      });
      return;
    }
    if (confirmedOrder) {
      setConfirmedOrder(null);
    }
    setErrorMessage(null);
    setSelectedIds((prev) => {
      if (prev.includes(seat.id)) {
        return prev.filter((id) => id !== seat.id);
      }
      if (show && prev.length >= show.maxSeatsPerHold) {
        pushToast({
          tone: 'warning',
          title: `Maximum ${show.maxSeatsPerHold} seats per hold`,
          body: 'Deselect a seat to pick a different one.',
        });
        return prev;
      }
      return [...prev, seat.id];
    });
  };

  const handleQuickPick = async (tier?: SeatTier) => {
    if (!show || activeHold) return;
    setErrorMessage(null);
    try {
      const res = await api.findBestAvailable(show.id, 2, tier);
      if (res.seats.length === 0) {
        pushToast({
          tone: 'warning',
          title: 'No adjacent pair available',
          body: tier ? `Try another section outside ${tier}.` : 'All pairs are currently taken.',
        });
        return;
      }
      setConfirmedOrder(null);
      setSelectedIds(res.seats.map((s) => s.id));
      pushToast({
        tone: 'success',
        title: `Best pair highlighted`,
        body: res.seats.map((s) => s.id).join(' & '),
      });
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Quick-pick failed',
        body: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const handleCreateHold = async () => {
    if (!show || selectedIds.length === 0) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await api.createHold(show.id, selectedIds, profileId, makeIdempotencyKey('hold'));
      setActiveHold(res.hold);
      setSelectedIds([]);
      setScenario('normal');
      payIdempotencyKeyRef.current = makeIdempotencyKey('pay');
      pushToast({
        tone: 'success',
        title: `Held ${res.hold.seatIds.length} seat${res.hold.seatIds.length > 1 ? 's' : ''}`,
        body: `Reserved exclusively for ${Math.round(show.holdTtlSeconds / 60)} minutes.`,
      });
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Could not lock those seats.';
      setErrorMessage(msg);
      pushToast({ tone: 'error', title: 'Hold conflict', body: msg });
      if (err instanceof ApiError && err.status === 409) {
        void loadShowState(show.id, profileId);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseHold = async () => {
    if (!activeHold) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await api.releaseHold(activeHold.id, profileId);
      const released = activeHold.seatIds;
      setActiveHold(null);
      pushToast(
        res.hold.status === 'EXPIRED'
          ? {
              tone: 'warning',
              title: 'Hold already expired',
              body: `${released.join(', ')} had already returned to sale.`,
            }
          : {
              tone: 'info',
              title: 'Hold released',
              body: `${released.join(', ')} returned to sale.`,
            },
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to release hold.');
    } finally {
      setBusy(false);
    }
  };

  const handlePayHold = async () => {
    if (!activeHold || !show) return;
    if (!buyerName.trim()) {
      setErrorMessage('Please enter the full name for the ticket holder.');
      return;
    }
    if (!buyerEmail.trim() || !buyerEmail.includes('@')) {
      setErrorMessage('Please enter a valid confirmation email address.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await api.confirmPayment({
        holdId: activeHold.id,
        userId: profileId,
        buyerName: buyerName.trim(),
        buyerEmail: buyerEmail.trim(),
        idempotencyKey: payIdempotencyKeyRef.current,
        scenario,
      });
      if (res.order.status === 'REFUNDED') {
        setActiveHold(null);
        setErrorMessage(res.order.failureReason ?? 'This payment was refunded because the hold expired.');
        pushToast({
          tone: 'warning',
          title: 'Payment was refunded',
          body: 'Your hold had expired, so no seat was charged.',
        });
        void loadShowState(show.id, profileId);
        return;
      }
      setConfirmedOrder(res.order);
      setActiveHold(null);
      pushToast({
        tone: 'success',
        title: 'Tickets confirmed',
        body: `Order ${res.order.id} · ${res.order.seatIds.join(', ')}`,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
        if (err.code === 'PAYMENT_DECLINED') {
          // Rotate idempotency key so user can retry with another payment method
          payIdempotencyKeyRef.current = makeIdempotencyKey('pay');
          pushToast({
            tone: 'warning',
            title: 'Payment declined',
            body: 'Your seats are still held so you can retry.',
          });
        } else if (err.status === 410) {
          setActiveHold(null);
          pushToast({
            tone: 'warning',
            title: err.code === 'HOLD_EXPIRED_REFUNDED' ? 'Auto-refund issued' : 'Hold expired',
            body: err.message,
          });
          void loadShowState(show.id, profileId);
        }
      } else {
        setErrorMessage('Payment request failed.');
      }
    } finally {
      setBusy(false);
    }
  };

  const selectedSeats = useMemo(() => {
    const byId = new Map(seats.map((s) => [s.id, s]));
    return selectedIds.map((id) => byId.get(id)).filter((s): s is SeatDTO => Boolean(s));
  }, [seats, selectedIds]);

  return (
    <div className="app-shell">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        connected={connected}
        profiles={PROFILES}
        activeProfile={activeProfile}
        onProfileChange={handleProfileChange}
        auditCount={auditEvents.length}
        profileSwitchDisabled={busy}
      />

      {loading || !show ? (
        <div className="page-container" style={{ textAlign: 'center', paddingTop: 80, color: '#7c776b' }}>
          Loading box office…
        </div>
      ) : activeTab === 'book' ? (
        <>
          <section className="show-band">
            <div className="show-band-inner">
              <div>
                <div className="show-kicker">
                  <div className="show-switcher" role="group" aria-label="Choose concert">
                    {shows.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className={`show-switch-btn ${s.id === show.id ? 'active' : ''}`}
                        onClick={() => setActiveShowId(s.id)}
                      >
                        {s.artist}
                      </button>
                    ))}
                  </div>
                  <span style={{ fontSize: 12, color: '#7c776b' }}>{show.tourSubtitle}</span>
                </div>
                <h1 className="show-title">
                  {show.artist} <em>— {show.title}</em>
                </h1>
                <div className="show-meta">
                  <span className="show-meta-item">
                    <MapPin size={14} color="#7c776b" />
                    {show.venue}, {show.city}
                  </span>
                  <span className="show-meta-item">
                    <Calendar size={14} color="#7c776b" />
                    {formatShowDate(show.startsAt)}
                  </span>
                  <span className="show-meta-item">
                    <Clock size={14} color="#7c776b" />
                    {Math.round(show.holdTtlSeconds / 60)}-min exclusive seat hold
                  </span>
                </div>
              </div>

              <div className="show-stats" aria-label="Live seat inventory">
                <div className="stat-cell">
                  <span className="stat-label">Available</span>
                  <span className="stat-value ok">{show.availableSeats}</span>
                </div>
                <div className="stat-cell">
                  <span className="stat-label">Held</span>
                  <span className="stat-value warn">{show.heldSeats}</span>
                </div>
                <div className="stat-cell">
                  <span className="stat-label">Sold</span>
                  <span className="stat-value">{show.soldSeats}</span>
                </div>
              </div>
            </div>
          </section>

          <main className="workspace">
            <SeatMap
              key={show.id}
              seats={seats}
              selectedIds={selectedIds}
              currentUserId={profileId}
              activeHoldSeatIds={activeHold?.seatIds ?? []}
              tierFilter={tierFilter}
              onTierFilterChange={setTierFilter}
              onSeatClick={handleSeatClick}
              onQuickPick={handleQuickPick}
              recentlyChangedIds={recentlyChangedIds}
              nowMs={nowMs}
              disabled={busy}
            />

            <CheckoutRail
              show={show}
              selectedSeats={selectedSeats}
              activeHold={activeHold}
              confirmedOrder={confirmedOrder}
              activeProfile={activeProfile}
              buyerName={buyerName}
              buyerEmail={buyerEmail}
              onBuyerNameChange={setBuyerName}
              onBuyerEmailChange={setBuyerEmail}
              scenario={scenario}
              onScenarioChange={setScenario}
              onRemoveSeat={(id) => setSelectedIds((prev) => prev.filter((x) => x !== id))}
              onQuickPick={handleQuickPick}
              onCreateHold={handleCreateHold}
              onReleaseHold={handleReleaseHold}
              onPayHold={handlePayHold}
              onResetOrder={() => {
                setConfirmedOrder(null);
                setErrorMessage(null);
              }}
              busy={busy}
              errorMessage={errorMessage}
              nowMs={nowMs}
            />
          </main>
        </>
      ) : activeTab === 'lab' ? (
        <ContentionLab
          show={show}
          seats={seats}
          onShowMutated={() => void loadShowState(show.id, profileId)}
        />
      ) : (
        <AuditLedger
          show={show}
          events={auditEvents}
          onRefresh={() => void loadShowState(show.id, profileId)}
        />
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;

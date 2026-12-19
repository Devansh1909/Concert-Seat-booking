import { useMemo } from 'react';
import { CheckCircle2, Lock, ShieldCheck, Ticket, X } from 'lucide-react';
import type { BuyerProfile, HoldDTO, OrderDTO, PaymentScenario, SeatDTO, SeatTier, ShowDTO } from '../types';
import { formatClock, formatMoney, formatShowDate } from '../api';

interface CheckoutRailProps {
  show: ShowDTO;
  selectedSeats: SeatDTO[];
  activeHold: HoldDTO | null;
  confirmedOrder: OrderDTO | null;
  activeProfile: BuyerProfile;
  buyerName: string;
  buyerEmail: string;
  onBuyerNameChange: (v: string) => void;
  onBuyerEmailChange: (v: string) => void;
  scenario: PaymentScenario;
  onScenarioChange: (s: PaymentScenario) => void;
  onRemoveSeat: (seatId: string) => void;
  onQuickPick: (tier?: SeatTier) => void;
  onCreateHold: () => void;
  onReleaseHold: () => void;
  onPayHold: () => void;
  onResetOrder: () => void;
  busy: boolean;
  errorMessage: string | null;
  nowMs: number;
}

function Barcode({ seed }: { seed: string }) {
  const bars = useMemo(() => {
    const widths: number[] = [];
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let i = 0; i < 42; i++) {
      h ^= h >>> 13;
      h = Math.imul(h, 1274126177);
      const val = Math.abs(h) % 4;
      widths.push(val === 0 ? 1.5 : val === 1 ? 2.5 : val === 2 ? 3.5 : 1);
    }
    return widths;
  }, [seed]);

  return (
    <div className="barcode" aria-hidden="true">
      {bars.map((w, idx) => (
        <span
          key={idx}
          style={{
            width: `${w}px`,
            opacity: idx % 7 === 0 ? 0.45 : 0.92,
          }}
        />
      ))}
    </div>
  );
}

export function CheckoutRail({
  show,
  selectedSeats,
  activeHold,
  confirmedOrder,
  buyerName,
  buyerEmail,
  onBuyerNameChange,
  onBuyerEmailChange,
  scenario,
  onScenarioChange,
  onRemoveSeat,
  onQuickPick,
  onCreateHold,
  onReleaseHold,
  onPayHold,
  onResetOrder,
  busy,
  errorMessage,
  nowMs,
}: CheckoutRailProps) {
  const subtotalSelected = selectedSeats.reduce((sum, s) => sum + s.priceCents, 0);
  const feeSelected = Math.round((subtotalSelected * show.serviceFeeRateBps) / 10000);
  const totalSelected = subtotalSelected + feeSelected;

  const remainingMs = activeHold ? Math.max(0, activeHold.expiresAt - nowMs) : 0;
  const holdDurationMs = activeHold ? Math.max(1000, activeHold.expiresAt - activeHold.createdAt) : 1000;
  const progressPct = activeHold ? Math.max(0, Math.min(100, (remainingMs / holdDurationMs) * 100)) : 0;
  const isUrgent = activeHold !== null && remainingMs <= 25_000;

  // STEP 3: Confirmed E-Ticket Pass
  if (confirmedOrder) {
    return (
      <aside className="rail" aria-label="Confirmed ticket pass">
        <div className="ticket-card">
          <div className="pass-status-banner">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={13} />
              Confirmed E-Ticket
            </span>
            <span>{confirmedOrder.id}</span>
          </div>

          <div className="ticket-body">
            <div className="ticket-eyebrow" style={{ color: '#7c776b' }}>
              {show.venue} · {show.city}
            </div>
            <h2
              className="serif"
              style={{ fontSize: 30, fontWeight: 400, margin: '4px 0 2px', lineHeight: 1.05 }}
            >
              {show.artist}
            </h2>
            <div style={{ fontSize: 12.5, color: '#534f46', marginBottom: 14 }}>
              {show.title} · {formatShowDate(show.startsAt)}
            </div>

            <div className="seat-list">
              {confirmedOrder.seatIds.map((id) => (
                <div key={id} className="seat-row-item">
                  <div className="seat-row-left">
                    <span className="seat-code-tag">{id}</span>
                    <span className="seat-row-meta">Verified Allocation</span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: '#1d6f52', fontWeight: 600 }}>
                    SOLD
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="perforation" />

          <div className="price-lines">
            <div className="price-line">
              <span>Ticket holder</span>
              <span style={{ fontWeight: 500, color: '#141310' }}>{confirmedOrder.buyerName}</span>
            </div>
            <div className="price-line">
              <span>Payment ref</span>
              <span className="mono" style={{ fontSize: 11.5 }}>{confirmedOrder.paymentRef}</span>
            </div>
            <div className="price-line total">
              <span>Total paid</span>
              <span className="mono">{formatMoney(confirmedOrder.totalCents)}</span>
            </div>
          </div>

          <div className="perforation" />

          <div className="ticket-body" style={{ paddingTop: 12 }}>
            <Barcode seed={confirmedOrder.id} />
            <div
              className="mono"
              style={{
                textAlign: 'center',
                fontSize: 10.5,
                color: '#7c776b',
                letterSpacing: '0.16em',
                marginTop: 4,
              }}
            >
              {confirmedOrder.id}
            </div>
            <button
              type="button"
              className="btn-primary btn-dark"
              style={{ marginTop: 14 }}
              onClick={onResetOrder}
            >
              Book More Seats
            </button>
          </div>
        </div>
      </aside>
    );
  }

  // STEP 2: Active Hold & Checkout
  if (activeHold) {
    return (
      <aside className="rail" aria-label="Active seat hold checkout">
        <div className="ticket-card">
          <div className="ticket-head">
            <div>
              <div className="ticket-eyebrow">Seats Reserved</div>
              <h2 className="ticket-heading">Complete checkout</h2>
            </div>
            <div className={`timer-pill ${isUrgent ? 'urgent' : ''}`} aria-live="off">
              {formatClock(remainingMs)}
            </div>
          </div>
          <div className="hold-progress-track">
            <div
              className={`hold-progress-fill ${isUrgent ? 'urgent' : ''}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="ticket-body">
            {errorMessage && <div className="error-inline">{errorMessage}</div>}

            <div className="seat-list">
              {activeHold.seats.map((seat) => (
                <div key={seat.id} className="seat-row-item">
                  <div className="seat-row-left">
                    <span className="seat-code-tag" style={{ background: '#c93b22' }}>
                      {seat.id}
                    </span>
                    <span className="seat-row-meta">
                      Row {seat.rowLabel}, Seat {seat.seatNumber}
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {formatMoney(seat.priceCents)}
                  </span>
                </div>
              ))}
            </div>

            <div className="form-field">
              <label htmlFor="buyer-name">Full name on ticket</label>
              <input
                id="buyer-name"
                value={buyerName}
                onChange={(e) => onBuyerNameChange(e.target.value)}
                placeholder="Alex Rivera"
              />
            </div>

            <div className="form-field">
              <label htmlFor="buyer-email">Confirmation email</label>
              <input
                id="buyer-email"
                type="email"
                value={buyerEmail}
                onChange={(e) => onBuyerEmailChange(e.target.value)}
                placeholder="alex@example.com"
              />
            </div>

            <div className="scenario-box">
              <div className="scenario-label">Payment gateway test mode</div>
              <div className="scenario-options">
                <label className="scenario-radio">
                  <input
                    type="radio"
                    name="scenario"
                    checked={scenario === 'normal'}
                    onChange={() => onScenarioChange('normal')}
                  />
                  <span>Standard approval (atomic commit)</span>
                </label>
                <label className="scenario-radio">
                  <input
                    type="radio"
                    name="scenario"
                    checked={scenario === 'slow_expire'}
                    onChange={() => onScenarioChange('slow_expire')}
                  />
                  <span>Slow gateway expires hold (proves auto-refund)</span>
                </label>
                <label className="scenario-radio">
                  <input
                    type="radio"
                    name="scenario"
                    checked={scenario === 'decline'}
                    onChange={() => onScenarioChange('decline')}
                  />
                  <span>Card declined (keeps seats held for retry)</span>
                </label>
              </div>
            </div>
          </div>

          <div className="perforation" />

          <div className="price-lines">
            <div className="price-line">
              <span>Tickets ({activeHold.seats.length})</span>
              <span className="mono">{formatMoney(activeHold.subtotalCents)}</span>
            </div>
            <div className="price-line">
              <span>Box-office fee ({(show.serviceFeeRateBps / 100).toFixed(1)}%)</span>
              <span className="mono">{formatMoney(activeHold.serviceFeeCents)}</span>
            </div>
            <div className="price-line total">
              <span>Total due</span>
              <span className="mono">{formatMoney(activeHold.totalCents)}</span>
            </div>
          </div>

          <div className="ticket-body" style={{ paddingTop: 4 }}>
            <button type="button" className="btn-primary" disabled={busy} onClick={onPayHold}>
              <Lock size={14} />
              <span>{busy ? 'Processing…' : `Pay ${formatMoney(activeHold.totalCents)}`}</span>
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={onReleaseHold}>
              Release hold & return seats
            </button>
            <div className="ticket-footnote">
              <ShieldCheck size={13} color="#1d6f52" />
              <span>Idempotent checkout · Hold ID {activeHold.id}</span>
            </div>
          </div>
        </div>
      </aside>
    );
  }

  // STEP 1: Pick Seats
  return (
    <aside className="rail" aria-label="Selected seats and reservation">
      <div className="ticket-card">
        <div className="ticket-head">
          <div>
            <div className="ticket-eyebrow">Your Order</div>
            <h2 className="ticket-heading">
              {selectedSeats.length === 0
                ? 'Select seats'
                : `${selectedSeats.length} seat${selectedSeats.length === 1 ? '' : 's'} picked`}
            </h2>
          </div>
          <span className="mono" style={{ fontSize: 11, color: 'rgba(255,255,255,0.65)', paddingTop: 4 }}>
            MAX {show.maxSeatsPerHold}
          </span>
        </div>

        <div className="ticket-body">
          {errorMessage && <div className="error-inline">{errorMessage}</div>}

          {selectedSeats.length === 0 ? (
            <div className="empty-selection">
              <Ticket size={26} strokeWidth={1.5} color="#7c776b" />
              <div className="empty-selection-title">Tap seats on the amphitheater map</div>
              <div className="empty-selection-sub">
                Seats lock exclusively for {Math.round(show.holdTtlSeconds / 60)} minutes while you complete checkout.
              </div>
              <div className="quick-pick-grid">
                <button type="button" className="btn-subtle" onClick={() => onQuickPick('FLOOR')}>
                  Best Floor (2)
                </button>
                <button type="button" className="btn-subtle" onClick={() => onQuickPick('LOWER')}>
                  Best Lower (2)
                </button>
                <button type="button" className="btn-subtle" onClick={() => onQuickPick('CLUB')}>
                  Best Club (2)
                </button>
                <button type="button" className="btn-subtle" onClick={() => onQuickPick('BALCONY')}>
                  Best Balcony (2)
                </button>
              </div>
            </div>
          ) : (
            <div className="seat-list">
              {selectedSeats.map((seat) => (
                <div key={seat.id} className="seat-row-item">
                  <div className="seat-row-left">
                    <span className="seat-code-tag">{seat.id}</span>
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 500 }}>{seat.sectionLabel}</div>
                      <div className="seat-row-meta">
                        Row {seat.rowLabel}, Seat {seat.seatNumber}
                      </div>
                    </div>
                  </div>
                  <div className="seat-row-right">
                    <span className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                      {formatMoney(seat.priceCents)}
                    </span>
                    <button
                      type="button"
                      className="seat-remove-btn"
                      onClick={() => onRemoveSeat(seat.id)}
                      aria-label={`Remove ${seat.id}`}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="perforation" />

        <div className="price-lines">
          <div className="price-line">
            <span>Subtotal</span>
            <span className="mono">{formatMoney(subtotalSelected)}</span>
          </div>
          <div className="price-line">
            <span>Service fee ({(show.serviceFeeRateBps / 100).toFixed(1)}%)</span>
            <span className="mono">{formatMoney(feeSelected)}</span>
          </div>
          <div className="price-line total">
            <span>Estimated total</span>
            <span className="mono">{formatMoney(totalSelected)}</span>
          </div>
        </div>

        <div className="ticket-body" style={{ paddingTop: 4 }}>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || selectedSeats.length === 0}
            onClick={onCreateHold}
          >
            <Lock size={14} />
            <span>
              {busy
                ? 'Locking seats…'
                : selectedSeats.length === 0
                  ? 'Select seats to hold'
                  : `Hold ${selectedSeats.length} Seat${selectedSeats.length === 1 ? '' : 's'} for ${formatClock(show.holdTtlSeconds * 1000)}`}
            </span>
          </button>
          <div className="ticket-footnote">
            <ShieldCheck size={13} color="#1d6f52" />
            <span>All-or-nothing hold · Zero double-sales</span>
          </div>
        </div>
      </div>

      <div className="guarantee-card">
        <div className="guarantee-item">
          <strong>ACID</strong>
          <span>Atomic DB locks</span>
        </div>
        <div className="guarantee-item">
          <strong>1s TTL</strong>
          <span>Auto expiry sweep</span>
        </div>
        <div className="guarantee-item">
          <strong>Safe Pay</strong>
          <span>Idempotent + refund</span>
        </div>
      </div>
    </aside>
  );
}

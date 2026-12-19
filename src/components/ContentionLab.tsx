import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Play, RefreshCw, ShieldAlert, Zap } from 'lucide-react';
import type { InvariantReport, SeatDTO, ShowDTO, SimulationOutcome } from '../types';
import { api } from '../api';

interface ContentionLabProps {
  show: ShowDTO;
  seats: SeatDTO[];
  onShowMutated: () => void;
}

export function ContentionLab({ show, seats, onShowMutated }: ContentionLabProps) {
  const availableSeats = useMemo(
    () => seats.filter((s) => s.status === 'AVAILABLE'),
    [seats],
  );
  const [scenario, setScenario] = useState<SimulationOutcome['scenario']>('single_seat_stampede');
  const [participants, setParticipants] = useState(50);
  const [targetSeatId, setTargetSeatId] = useState('');
  const [running, setRunning] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [result, setResult] = useState<SimulationOutcome | null>(null);
  const [invariants, setInvariants] = useState<InvariantReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshInvariants();
    setTargetSeatId('');
    setResult(null);
    setError(null);
  }, [show.id]);

  useEffect(() => {
    if (availableSeats.length === 0) {
      if (targetSeatId) setTargetSeatId('');
      return;
    }
    if (!targetSeatId || !availableSeats.some((s) => s.id === targetSeatId)) {
      setTargetSeatId(availableSeats[0].id);
    }
  }, [availableSeats, targetSeatId]);

  async function refreshInvariants() {
    try {
      const report = await api.checkInvariants();
      setInvariants(report);
    } catch {
      // ignore
    }
  }

  async function handleRun() {
    setRunning(true);
    setError(null);
    try {
      const seatIds =
        scenario === 'single_seat_stampede' || scenario === 'expiry_race'
          ? targetSeatId && availableSeats.some((s) => s.id === targetSeatId)
            ? [targetSeatId]
            : undefined
          : undefined;

      const outcome = await api.runSimulation({
        showId: show.id,
        scenario,
        participants,
        seatIds,
        ttlSeconds: 15,
      });
      setResult(outcome);
      setInvariants(outcome.invariants);
      onShowMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Simulation failed.');
    } finally {
      setRunning(false);
    }
  }

  async function handleResetShow() {
    setResetting(true);
    setError(null);
    try {
      await api.resetShow(show.id);
      setTargetSeatId('');
      onShowMutated();
      await refreshInvariants();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset failed.');
    } finally {
      setResetting(false);
    }
  }

  const totalRes = result ? Math.max(1, result.participants) : 1;

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1 className="page-title">Live Contention Lab</h1>
          <p className="page-sub">
            Fire real concurrent requests straight into the SQLite ACID booking engine for{' '}
            <strong>{show.artist}</strong>. Watch the exact winners, HTTP 409 conflicts, latencies, and
            live database invariants — then flip back to the Seat Map to see the seats locked in real time.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn-subtle" onClick={() => void refreshInvariants()}>
            <RefreshCw size={13} />
            <span>Re-verify Invariants</span>
          </button>
          <button type="button" className="btn-subtle" disabled={resetting} onClick={handleResetShow}>
            <span>{resetting ? 'Resetting…' : 'Reset Show Seats'}</span>
          </button>
        </div>
      </div>

      <div className="lab-grid">
        <div className="panel">
          <div className="panel-head">
            <h3 className="panel-title">Configure Stress Scenario</h3>
          </div>
          <div className="panel-body">
            {error && <div className="error-inline">{error}</div>}

            <button
              type="button"
              className={`scenario-card ${scenario === 'single_seat_stampede' ? 'active' : ''}`}
              onClick={() => setScenario('single_seat_stampede')}
            >
              <h4>Single-Seat Stampede</h4>
              <p>Dozens of buyers race for one exact seat at the same instant. Proves exactly 1 winner.</p>
            </button>

            <button
              type="button"
              className={`scenario-card ${scenario === 'overlap_bundles' ? 'active' : ''}`}
              onClick={() => setScenario('overlap_bundles')}
            >
              <h4>Overlapping Multi-Seat Bundles</h4>
              <p>Buyers request colliding 2–3 seat groups ([A,B], [B,C], [A,B,C]). Proves all-or-nothing atomicity.</p>
            </button>

            <button
              type="button"
              className={`scenario-card ${scenario === 'expiry_race' ? 'active' : ''}`}
              onClick={() => setScenario('expiry_race')}
            >
              <h4>Expiry & Late-Payment Race</h4>
              <p>A payment arrives after hold expiry while a rival claims the seat. Proves auto-refund + clean handoff.</p>
            </button>

            {(scenario === 'single_seat_stampede' || scenario === 'expiry_race') && (
              <div className="form-field" style={{ marginTop: 14 }}>
                <label htmlFor="target-seat">Target Seat</label>
                <select
                  id="target-seat"
                  value={targetSeatId}
                  disabled={availableSeats.length === 0}
                  onChange={(e) => setTargetSeatId(e.target.value)}
                >
                  {availableSeats.length === 0 ? (
                    <option value="">No available seats — click Reset Show Seats</option>
                  ) : (
                    availableSeats.slice(0, 60).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.id} — {s.sectionLabel} (Row {s.rowLabel}, Seat {s.seatNumber})
                      </option>
                    ))
                  )}
                </select>
              </div>
            )}

            {scenario !== 'expiry_race' && (
              <div className="form-field" style={{ marginTop: 10 }}>
                <label htmlFor="buyers-count">Concurrent Buyers ({participants})</label>
                <input
                  id="buyers-count"
                  type="range"
                  min={10}
                  max={150}
                  step={10}
                  value={participants}
                  onChange={(e) => setParticipants(Number(e.target.value))}
                  style={{ padding: 0, height: 24, border: 'none', accentColor: '#c93b22' }}
                />
                <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: '#7c776b' }}>
                  <span>10</span>
                  <span>50</span>
                  <span>100</span>
                  <span>150</span>
                </div>
              </div>
            )}

            <button
              type="button"
              className="btn-primary"
              style={{ marginTop: 14 }}
              disabled={
                running ||
                (scenario === 'overlap_bundles'
                  ? availableSeats.length < 4
                  : availableSeats.length === 0)
              }
              onClick={handleRun}
            >
              {running ? <Zap size={15} /> : <Play size={14} />}
              <span>{running ? 'Running concurrent storm…' : 'Launch Scenario'}</span>
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div className="panel">
            <div className="panel-head">
              <h3 className="panel-title">Outcome Telemetry</h3>
              {result && (
                <span className="mono" style={{ fontSize: 11, color: '#7c776b' }}>
                  TARGET: {result.targetSeats.join(', ')}
                </span>
              )}
            </div>
            <div className="panel-body">
              {!result ? (
                <div style={{ padding: '28px 12px', textAlign: 'center', color: '#7c776b' }}>
                  Pick a scenario on the left and press <strong>Launch Scenario</strong> to fire real
                  concurrent requests against the live database.
                </div>
              ) : (
                <>
                  <div className="metric-strip">
                    <div className="metric-tile">
                      <div className="metric-tile-label">201 Won</div>
                      <div className="metric-tile-value" style={{ color: '#1d6f52' }}>
                        {result.succeeded}
                      </div>
                    </div>
                    <div className="metric-tile">
                      <div className="metric-tile-label">409 Conflict</div>
                      <div className="metric-tile-value" style={{ color: '#a06614' }}>
                        {result.conflicts}
                      </div>
                    </div>
                    <div className="metric-tile">
                      <div className="metric-tile-label">410 Refunded</div>
                      <div className="metric-tile-value" style={{ color: '#c93b22' }}>
                        {result.expired}
                      </div>
                    </div>
                    <div className="metric-tile">
                      <div className="metric-tile-label">p95 Latency</div>
                      <div className="metric-tile-value">{result.latencyMs.p95}ms</div>
                    </div>
                  </div>

                  <div className="histogram-bar" aria-label="HTTP status breakdown">
                    {result.succeeded > 0 && (
                      <div
                        className="hist-won"
                        style={{ width: `${(result.succeeded / totalRes) * 100}%` }}
                        title={`${result.succeeded} succeeded (HTTP 201)`}
                      />
                    )}
                    {result.conflicts > 0 && (
                      <div
                        className="hist-conflict"
                        style={{ width: `${(result.conflicts / totalRes) * 100}%` }}
                        title={`${result.conflicts} conflicts (HTTP 409)`}
                      />
                    )}
                    {result.expired > 0 && (
                      <div
                        className="hist-expired"
                        style={{ width: `${(result.expired / totalRes) * 100}%` }}
                        title={`${result.expired} expired / auto-refunded (HTTP 410)`}
                      />
                    )}
                  </div>

                  <div style={{ fontSize: 13, color: '#534f46', marginBottom: 14 }}>
                    {result.note}
                  </div>

                  <div
                    className="mono"
                    style={{
                      display: 'flex',
                      gap: 18,
                      fontSize: 11.5,
                      color: '#7c776b',
                      paddingBottom: 12,
                      borderBottom: '1px solid #ede8dc',
                      marginBottom: 12,
                    }}
                  >
                    <span>min {result.latencyMs.min}ms</span>
                    <span>p50 {result.latencyMs.p50}ms</span>
                    <span>p95 {result.latencyMs.p95}ms</span>
                    <span>max {result.latencyMs.max}ms</span>
                  </div>

                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Virtual Buyer</th>
                          <th>Seats</th>
                          <th>HTTP</th>
                          <th>Outcome</th>
                          <th>Latency</th>
                          <th>Detail</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.samples.map((s) => (
                          <tr key={`${s.buyerId}-${s.latencyMs}-${s.httpStatus}`}>
                            <td className="mono">{s.buyerId}</td>
                            <td className="mono">{s.requestedSeats.join(', ')}</td>
                            <td className="mono">{s.httpStatus}</td>
                            <td>
                              <span
                                className={`event-badge ${
                                  s.outcome === 'WON'
                                    ? 'ok'
                                    : s.outcome === 'CONFLICT'
                                      ? 'warn'
                                      : 'bad'
                                }`}
                              >
                                {s.outcome}
                              </span>
                            </td>
                            <td className="mono">{s.latencyMs}ms</td>
                            <td style={{ color: '#534f46' }}>{s.detail}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <h3 className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                {invariants?.ok ? (
                  <CheckCircle2 size={15} color="#1d6f52" />
                ) : (
                  <ShieldAlert size={15} color="#b42318" />
                )}
                <span>Live Database Invariant Check</span>
              </h3>
              <span
                className={`event-badge ${invariants?.ok ? 'ok' : 'bad'}`}
              >
                {invariants?.ok ? 'ALL INVARIANTS PASS' : 'CHECK REQUIRED'}
              </span>
            </div>
            <div className="panel-body">
              {invariants && (
                <div className="invariants-grid" style={{ marginTop: 0 }}>
                  <div className={`invariant-pill ${invariants.doubleSoldSeats === 0 ? 'ok' : 'bad'}`}>
                    <span>Double-sold seats</span>
                    <strong className="mono">{invariants.doubleSoldSeats}</strong>
                  </div>
                  <div className={`invariant-pill ${invariants.orphanedHeldSeats === 0 ? 'ok' : 'bad'}`}>
                    <span>Orphaned holds</span>
                    <strong className="mono">{invariants.orphanedHeldSeats}</strong>
                  </div>
                  <div className={`invariant-pill ${invariants.soldWithoutLedgerEntry === 0 ? 'ok' : 'bad'}`}>
                    <span>Sold w/o ledger row</span>
                    <strong className="mono">{invariants.soldWithoutLedgerEntry}</strong>
                  </div>
                  <div className={`invariant-pill ${invariants.activeExpiredHolds === 0 ? 'ok' : 'bad'}`}>
                    <span>Unreaped expired</span>
                    <strong className="mono">{invariants.activeExpiredHolds}</strong>
                  </div>
                  <div className={`invariant-pill ${invariants.paidOrdersMissingSeats === 0 ? 'ok' : 'bad'}`}>
                    <span>Paid w/o seats</span>
                    <strong className="mono">{invariants.paidOrdersMissingSeats}</strong>
                  </div>
                  <div className="invariant-pill">
                    <span>Refunded orders</span>
                    <strong className="mono">{invariants.totals.refundedOrders}</strong>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

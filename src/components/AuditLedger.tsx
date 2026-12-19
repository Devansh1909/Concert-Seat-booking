import { useMemo, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import type { AuditLogDTO, ShowDTO } from '../types';

interface AuditLedgerProps {
  show: ShowDTO;
  events: AuditLogDTO[];
  onRefresh: () => void;
}

const FILTERS = [
  'ALL',
  'HOLD_CREATED',
  'HOLD_EXPIRED',
  'HOLD_RELEASED',
  'HOLD_CONFLICT',
  'PAYMENT_CONFIRMED',
  'PAYMENT_IDEMPOTENT_REPLAY',
  'PAYMENT_REJECTED_EXPIRED',
  'PAYMENT_DECLINED',
  'AUTO_REFUNDED',
  'SHOW_RESET',
] as const;

function badgeClass(type: string): string {
  if (type === 'PAYMENT_CONFIRMED' || type === 'HOLD_CREATED') return 'ok';
  if (type === 'HOLD_CONFLICT' || type === 'HOLD_EXPIRED' || type === 'HOLD_RELEASED') return 'warn';
  if (type === 'AUTO_REFUNDED' || type === 'PAYMENT_DECLINED' || type === 'PAYMENT_REJECTED_EXPIRED') return 'bad';
  return '';
}

function formatTime(ts: number): string {
  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ts));
}

export function AuditLedger({ show, events, onRefresh }: AuditLedgerProps) {
  const [filter, setFilter] = useState<string>('ALL');

  const filtered = useMemo(() => {
    if (filter === 'ALL') return events;
    return events.filter((e) => e.eventType === filter);
  }, [events, filter]);

  function handleExportJson() {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stagepass-audit-${show.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1 className="page-title">Audit Ledger</h1>
          <p className="page-sub">
            Immutable chronological record of every hold, conflict, automatic expiry, payment, and
            reversal committed for <strong>{show.artist}</strong>. Updates stream live over SSE.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn-subtle" onClick={onRefresh}>
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
          <button type="button" className="btn-subtle" onClick={handleExportJson}>
            <Download size={13} />
            <span>Export JSON</span>
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head" style={{ flexWrap: 'wrap' }}>
          <div className="tier-filters">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                className={`tier-chip ${filter === f ? 'active' : ''}`}
                onClick={() => setFilter(f)}
              >
                {f === 'ALL' ? `All (${events.length})` : f.replace(/_/g, ' ')}
              </button>
            ))}
          </div>
        </div>

        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Seq</th>
                <th>Time</th>
                <th>Event</th>
                <th>Actor</th>
                <th>Seats</th>
                <th>Summary</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: '#7c776b', padding: 28 }}>
                    No events match this filter yet. Try holding a seat or running a Contention Lab storm.
                  </td>
                </tr>
              ) : (
                filtered.map((ev) => (
                  <tr key={ev.id}>
                    <td className="mono" style={{ color: '#7c776b' }}>
                      #{ev.seq}
                    </td>
                    <td className="mono">{formatTime(ev.createdAt)}</td>
                    <td>
                      <span className={`event-badge ${badgeClass(ev.eventType)}`}>
                        {ev.eventType}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {ev.actorId}
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {ev.seatIds.length > 0 ? ev.seatIds.join(', ') : '—'}
                    </td>
                    <td style={{ color: '#534f46' }}>{ev.summary}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

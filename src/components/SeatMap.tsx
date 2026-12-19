import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus, RotateCcw, Sparkles } from 'lucide-react';
import type { SeatDTO, SeatTier } from '../types';
import { formatClock, formatMoney } from '../api';

interface SeatMapProps {
  seats: SeatDTO[];
  selectedIds: string[];
  currentUserId: string;
  activeHoldSeatIds: string[];
  tierFilter: SeatTier | 'ALL';
  onTierFilterChange: (tier: SeatTier | 'ALL') => void;
  onSeatClick: (seat: SeatDTO) => void;
  onQuickPick: (tier?: SeatTier) => void;
  recentlyChangedIds: Record<string, number>;
  nowMs: number;
  disabled?: boolean;
}

const TIER_META: Record<SeatTier, { label: string; color: string; short: string }> = {
  FLOOR: { label: 'Floor Pit', color: '#b47717', short: 'Floor' },
  LOWER: { label: 'Lower Bowl', color: '#1d6f52', short: 'Lower' },
  CLUB: { label: 'Club Mezzanine', color: '#35587a', short: 'Club' },
  BALCONY: { label: 'Upper Balcony', color: '#6f4c5d', short: 'Balcony' },
};

const TIER_ORDER: SeatTier[] = ['FLOOR', 'LOWER', 'CLUB', 'BALCONY'];

interface PositionedSeat {
  seat: SeatDTO;
  x: number;
  y: number;
  deg: number;
}

interface RowArcMeta {
  rowLabel: string;
  tier: SeatTier;
  sectionLabel: string;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
  radius: number;
  startAngleDeg: number;
  endAngleDeg: number;
}

const CX = 500;
const CY = -165;

export function SeatMap({
  seats,
  selectedIds,
  currentUserId,
  activeHoldSeatIds,
  tierFilter,
  onTierFilterChange,
  onSeatClick,
  onQuickPick,
  recentlyChangedIds,
  nowMs,
  disabled = false,
}: SeatMapProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef({ x: 0, y: 0, panX: 0, panY: 0, scale: 1 });
  const [hovered, setHovered] = useState<{ seat: SeatDTO; x: number; y: number } | null>(null);

  // Non-passive native wheel listener so zoom never triggers browser passive-listener error or scrolls page
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.14 : -0.14;
      setZoom((z) => Math.max(0.8, Math.min(2.3, Number((z + delta).toFixed(2)))));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Keep tooltip synced with live seat updates (e.g., if hovered seat gets held/sold)
  useEffect(() => {
    setHovered((prev) => {
      if (!prev) return null;
      const fresh = seats.find((s) => s.id === prev.seat.id);
      if (!fresh) return null;
      return { ...prev, seat: fresh };
    });
  }, [seats]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const holdSet = useMemo(() => new Set(activeHoldSeatIds), [activeHoldSeatIds]);

  const tierPrices = useMemo(() => {
    const map = new Map<SeatTier, number>();
    for (const s of seats) {
      if (!map.has(s.tier)) map.set(s.tier, s.priceCents);
    }
    return map;
  }, [seats]);

  const { positioned, rows, sectionBands } = useMemo(() => {
    // Group seats by tier then row
    const byTier = new Map<SeatTier, Map<string, SeatDTO[]>>();
    for (const s of seats) {
      if (!byTier.has(s.tier)) byTier.set(s.tier, new Map());
      const rowsMap = byTier.get(s.tier)!;
      if (!rowsMap.has(s.rowLabel)) rowsMap.set(s.rowLabel, []);
      rowsMap.get(s.rowLabel)!.push(s);
    }

    const posList: PositionedSeat[] = [];
    const rowMeta: RowArcMeta[] = [];
    const bands: Array<{ tier: SeatTier; label: string; priceCents: number; y: number; radius: number }> = [];

    let radius = 310;
    const rowSpacing = 33;
    const sectionGap = 24;

    for (const tier of TIER_ORDER) {
      const rowsMap = byTier.get(tier);
      if (!rowsMap || rowsMap.size === 0) continue;

      const sortedRowLabels = Array.from(rowsMap.keys()).sort();
      const firstRowSeats = rowsMap.get(sortedRowLabels[0])!;
      bands.push({
        tier,
        label: firstRowSeats[0].sectionLabel.toUpperCase(),
        priceCents: firstRowSeats[0].priceCents,
        y: CY + radius - 14,
        radius: radius - 15,
      });

      for (const label of sortedRowLabels) {
        const list = rowsMap.get(label)!.slice().sort((a, b) => a.seatNumber - b.seatNumber);
        const count = list.length;

        // Add subtle architectural center aisle gaps on larger rows
        const hasTwoAisles = count >= 18;
        const leftBreak = Math.floor(count * 0.28);
        const rightBreak = Math.ceil(count * 0.72);
        const aisleExtraDeg = hasTwoAisles ? 2.4 : count >= 14 ? 1.5 : 0;

        // Target arc length based on seat count so seat spacing feels uniform
        const spacingPx = count >= 24 ? 22.8 : count >= 18 ? 24.5 : 26.5;
        const totalArcLen = (count - 1) * spacingPx;
        const baseSpanDeg = (totalArcLen / radius) * (180 / Math.PI);
        const totalSpanDeg = baseSpanDeg + (hasTwoAisles ? aisleExtraDeg * 2 : aisleExtraDeg);
        const startDeg = -totalSpanDeg / 2;

        let firstX = 0;
        let firstY = 0;
        let lastX = 0;
        let lastY = 0;

        list.forEach((seat, idx) => {
          const frac = count === 1 ? 0.5 : idx / (count - 1);
          let angleDeg = startDeg + frac * baseSpanDeg;

          if (hasTwoAisles) {
            if (idx >= leftBreak) angleDeg += aisleExtraDeg;
            if (idx >= rightBreak) angleDeg += aisleExtraDeg;
          } else if (aisleExtraDeg > 0 && idx >= Math.floor(count / 2)) {
            angleDeg += aisleExtraDeg;
          }

          const rad = (angleDeg * Math.PI) / 180;
          const x = CX + radius * Math.sin(rad);
          const y = CY + radius * Math.cos(rad);

          posList.push({ seat, x, y, deg: -angleDeg });
          if (idx === 0) {
            firstX = x;
            firstY = y;
          }
          if (idx === count - 1) {
            lastX = x;
            lastY = y;
          }
        });

        rowMeta.push({
          rowLabel: label,
          tier,
          sectionLabel: list[0].sectionLabel,
          leftX: firstX - 24,
          leftY: firstY,
          rightX: lastX + 24,
          rightY: lastY,
          radius,
          startAngleDeg: startDeg,
          endAngleDeg: startDeg + totalSpanDeg,
        });

        radius += rowSpacing;
      }

      radius += sectionGap;
    }

    return { positioned: posList, rows: rowMeta, sectionBands: bands };
  }, [seats]);

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest('.seat-node')) return;
    const rect = svgRef.current?.getBoundingClientRect();
    const scale = rect && rect.width > 0 ? 1000 / rect.width : 1;
    setDragging(true);
    dragStart.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, scale };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragging) {
      const s = dragStart.current.scale;
      setPan({
        x: dragStart.current.panX + (e.clientX - dragStart.current.x) * s,
        y: dragStart.current.panY + (e.clientY - dragStart.current.y) * s,
      });
    }
    if (hovered && wrapRef.current) {
      const rect = wrapRef.current.getBoundingClientRect();
      setHovered((prev) =>
        prev ? { ...prev, x: e.clientX - rect.left, y: e.clientY - rect.top } : null,
      );
    }
  };

  const handlePointerUp = (e?: React.PointerEvent<SVGSVGElement>) => {
    if (e) {
      try {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      } catch {
        // ignore if pointer not captured
      }
    }
    setDragging(false);
  };

  const handleResetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const tooltipStyle = useMemo<React.CSSProperties>(() => {
    if (!hovered || !wrapRef.current) return { display: 'none' };
    const w = wrapRef.current.clientWidth;
    const h = wrapRef.current.clientHeight;
    const flipX = hovered.x + 235 > w;
    const flipY = hovered.y + 135 > h;
    return {
      left: flipX ? Math.max(10, hovered.x - 230) : hovered.x + 16,
      top: flipY ? Math.max(10, hovered.y - 125) : hovered.y + 16,
    };
  }, [hovered]);

  return (
    <section className="map-card" aria-label="Interactive concert seating map">
      <div className="map-toolbar">
        <div className="tier-filters" role="group" aria-label="Filter by seating tier">
          <button
            type="button"
            className={`tier-chip ${tierFilter === 'ALL' ? 'active' : ''}`}
            onClick={() => onTierFilterChange('ALL')}
          >
            All Tiers
          </button>
          {TIER_ORDER.map((tier) => {
            const price = tierPrices.get(tier);
            if (!price) return null;
            return (
              <button
                key={tier}
                type="button"
                className={`tier-chip ${tierFilter === tier ? 'active' : ''}`}
                onClick={() => onTierFilterChange(tierFilter === tier ? 'ALL' : tier)}
              >
                <span className="tier-swatch" style={{ background: TIER_META[tier].color }} />
                <span>{TIER_META[tier].short}</span>
                <span className="mono" style={{ opacity: 0.72, fontSize: 11 }}>
                  {formatMoney(price).replace('.00', '')}
                </span>
              </button>
            );
          })}
        </div>

        <div className="map-controls">
          <button
            type="button"
            className="btn-subtle"
            disabled={disabled}
            onClick={() => onQuickPick(tierFilter === 'ALL' ? undefined : tierFilter)}
            title="Highlight the best 2 adjacent available seats"
          >
            <Sparkles size={13} />
            <span>Best 2</span>
          </button>
          <button
            type="button"
            className="btn-subtle btn-icon"
            onClick={() => setZoom((z) => Math.max(0.8, Number((z - 0.2).toFixed(2))))}
            aria-label="Zoom out"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="btn-subtle btn-icon"
            onClick={() => setZoom((z) => Math.min(2.3, Number((z + 0.2).toFixed(2))))}
            aria-label="Zoom in"
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="btn-subtle btn-icon"
            onClick={handleResetView}
            aria-label="Reset map view"
            title="Reset zoom and pan"
          >
            <RotateCcw size={13} />
          </button>
        </div>
      </div>

      <div ref={wrapRef} className="map-stage-wrap">
        <svg
          ref={svgRef}
          viewBox="0 0 1000 585"
          className="map-svg"
          style={{ cursor: dragging ? 'grabbing' : 'grab' }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={() => {
            handlePointerUp();
            setHovered(null);
          }}
        >
          <defs>
            {/* Architectural diagonal hatch pattern for seats held by another buyer */}
            <pattern
              id="held-hatch"
              width="5"
              height="5"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="5" height="5" fill="#f7eed8" />
              <line x1="0" y1="0" x2="0" y2="5" stroke="#d5a852" strokeWidth="1.6" />
            </pattern>

            {/* Subtle cross-hatch for sold seats */}
            <pattern
              id="sold-hatch"
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(-45)"
            >
              <rect width="6" height="6" fill="#dfdbd1" />
              <line x1="0" y1="0" x2="0" y2="6" stroke="#cbc5b8" strokeWidth="1.1" />
            </pattern>

            <linearGradient id="stage-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#1f1d19" />
              <stop offset="100%" stopColor="#12110e" />
            </linearGradient>
          </defs>

          <g transform={`translate(${pan.x}, ${pan.y}) translate(500, 290) scale(${zoom}) translate(-500, -290)`}>
            {/* Subtle acoustic guide arcs */}
            {sectionBands.map((band) => {
              const halfRad = (34 * Math.PI) / 180;
              const x1 = CX - band.radius * Math.sin(halfRad);
              const y1 = CY + band.radius * Math.cos(halfRad);
              const x2 = CX + band.radius * Math.sin(halfRad);
              const y2 = CY + band.radius * Math.cos(halfRad);
              return (
                <g key={band.tier}>
                  <path
                    d={`M ${x1} ${y1} A ${band.radius} ${band.radius} 0 0 0 ${x2} ${y2}`}
                    fill="none"
                    stroke="#ded8ca"
                    strokeWidth="1"
                    strokeDasharray="3 5"
                  />
                  <rect
                    x={CX - 94}
                    y={band.y - 10}
                    width={188}
                    height={16}
                    rx={8}
                    fill="#fbfaf6"
                  />
                  <text
                    x={CX}
                    y={band.y + 1.5}
                    textAnchor="middle"
                    fill={TIER_META[band.tier].color}
                    fontSize="9.5"
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="600"
                    letterSpacing="0.12em"
                  >
                    {band.label} · {formatMoney(band.priceCents).replace('.00', '')}
                  </text>
                </g>
              );
            })}

            {/* Architectural Stage Arc */}
            <g>
              <path
                d="M 290 22 Q 500 92 710 22 L 732 62 Q 500 134 268 62 Z"
                fill="url(#stage-fill)"
              />
              <path
                d="M 268 62 Q 500 134 732 62"
                fill="none"
                stroke="#c93b22"
                strokeWidth="2.5"
              />
              <text
                x="500"
                y="62"
                textAnchor="middle"
                fill="#f6f3ec"
                fontFamily="JetBrains Mono, monospace"
                fontSize="12"
                fontWeight="600"
                letterSpacing="0.28em"
              >
                STAGE
              </text>
              <text
                x="500"
                y="79"
                textAnchor="middle"
                fill="rgba(246, 243, 236, 0.55)"
                fontFamily="DM Sans, sans-serif"
                fontSize="9.5"
                letterSpacing="0.08em"
              >
                FRONT OF HOUSE · ACOUSTIC CENTER
              </text>
            </g>

            {/* Row labels on left & right wings */}
            {rows.map((r) => (
              <g key={`${r.tier}-${r.rowLabel}`} opacity={tierFilter !== 'ALL' && tierFilter !== r.tier ? 0.25 : 0.85}>
                <text
                  x={r.leftX}
                  y={r.leftY + 3.5}
                  textAnchor="middle"
                  fontFamily="JetBrains Mono, monospace"
                  fontSize="9.5"
                  fontWeight="600"
                  fill="#7c776b"
                >
                  {r.rowLabel}
                </text>
                <text
                  x={r.rightX}
                  y={r.rightY + 3.5}
                  textAnchor="middle"
                  fontFamily="JetBrains Mono, monospace"
                  fontSize="9.5"
                  fontWeight="600"
                  fill="#7c776b"
                >
                  {r.rowLabel}
                </text>
              </g>
            ))}

            {/* Individual clickable seats */}
            {positioned.map(({ seat, x, y, deg }) => {
              const isSelected = selectedSet.has(seat.id);
              const isMyHold = holdSet.has(seat.id) || (seat.status === 'HELD' && seat.heldByUserId === currentUserId);
              const isHeldOther = seat.status === 'HELD' && !isMyHold;
              const isSold = seat.status === 'SOLD';
              const isDimmed = tierFilter !== 'ALL' && seat.tier !== tierFilter && !isSelected && !isMyHold;
              const changedAt = recentlyChangedIds[seat.id];
              const tierColor = TIER_META[seat.tier].color;

              let fill = '#ffffff';
              let stroke = tierColor;
              let strokeWidth = 1.6;
              let strokeDasharray: string | undefined;

              if (isMyHold) {
                fill = '#c93b22';
                stroke = '#8f2512';
                strokeWidth = 1.8;
              } else if (isSelected) {
                fill = '#141310';
                stroke = '#141310';
                strokeWidth = 1.8;
              } else if (isHeldOther) {
                fill = 'url(#held-hatch)';
                stroke = '#b6832c';
                strokeWidth = 1.25;
                strokeDasharray = '2.5 1.5';
              } else if (isSold) {
                fill = 'url(#sold-hatch)';
                stroke = '#b7b1a4';
                strokeWidth = 1;
              }

              const classNames = ['seat-node'];
              if (isSold) classNames.push('seat-sold');
              if (isHeldOther) classNames.push('seat-held-other');
              if (isSelected) classNames.push('seat-selected');
              if (isMyHold) classNames.push('seat-my-hold');
              if (isDimmed) classNames.push('seat-dimmed');

              return (
                <g
                  key={seat.id}
                  transform={`translate(${x}, ${y}) rotate(${deg})`}
                  className={classNames.join(' ')}
                  role="button"
                  tabIndex={isSold || isHeldOther ? -1 : 0}
                  aria-label={`${seat.id}, ${seat.sectionLabel}, Row ${seat.rowLabel} Seat ${seat.seatNumber}, ${formatMoney(seat.priceCents)}, ${isMyHold ? 'held by you' : isHeldOther ? 'held by another buyer' : seat.status.toLowerCase()}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (disabled || isSold || isHeldOther) return;
                    onSeatClick(seat);
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !disabled && !isSold && !isHeldOther) {
                      e.preventDefault();
                      onSeatClick(seat);
                    }
                  }}
                  onMouseEnter={(e) => {
                    if (!wrapRef.current) return;
                    const rect = wrapRef.current.getBoundingClientRect();
                    setHovered({ seat, x: e.clientX - rect.left, y: e.clientY - rect.top });
                  }}
                  onMouseLeave={() => setHovered(null)}
                >
                  {/* Generous invisible hit box so every seat clicks effortlessly in one go */}
                  <rect
                    x={-11}
                    y={-10.5}
                    width={22}
                    height={21}
                    fill="transparent"
                  />

                  {/* Crisp hover ring (no CSS transform — never displaces seat coordinates!) */}
                  <rect
                    x={-10.4}
                    y={-9.4}
                    width={20.8}
                    height={18.8}
                    rx={5.2}
                    fill="none"
                    stroke={isMyHold ? '#c93b22' : isSelected ? '#141310' : tierColor}
                    strokeWidth="1.6"
                    className="seat-hover-ring"
                  />

                  {/* Live SSE transition flash ring */}
                  {changedAt && (
                    <rect
                      key={changedAt}
                      x={-11}
                      y={-10}
                      width={22}
                      height={20}
                      rx={6}
                      fill="none"
                      stroke={isSold ? '#141310' : isHeldOther ? '#d99a32' : '#1d6f52'}
                      className="seat-pulse-ring"
                    />
                  )}

                  {/* Active hold breathing ring */}
                  {isMyHold && (
                    <rect
                      x={-10.5}
                      y={-9.5}
                      width={21}
                      height={19}
                      rx={5.5}
                      fill="none"
                      stroke="#c93b22"
                      strokeWidth="1.5"
                      className="seat-hold-ring"
                    />
                  )}

                  {/* Seat backrest silhouette (subtle rounded chair shape) */}
                  <rect
                    className="seat-body"
                    x={-8.2}
                    y={-7.2}
                    width={16.4}
                    height={14.4}
                    rx={3.6}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={strokeWidth}
                    strokeDasharray={strokeDasharray}
                  />
                  {/* Subtle seat cushion line for tactile blueprint feel */}
                  {!isSold && !isHeldOther && !isSelected && !isMyHold && (
                    <line
                      x1={-4.6}
                      y1={3.6}
                      x2={4.6}
                      y2={3.6}
                      stroke={tierColor}
                      strokeWidth={1.2}
                      strokeLinecap="round"
                      opacity={0.45}
                      pointerEvents="none"
                    />
                  )}

                  {/* Crisp checkmark/dot inside selected or your-hold seats */}
                  {(isSelected || isMyHold) && (
                    <circle cx={0} cy={0} r={2.4} fill="#ffffff" pointerEvents="none" />
                  )}
                </g>
              );
            })}
          </g>
        </svg>

        {/* Floating Tooltip */}
        {hovered && (
          <div className="seat-tooltip" style={tooltipStyle}>
            <div className="seat-tooltip-top">
              <span className="seat-tooltip-code">{hovered.seat.id}</span>
              <span className="seat-tooltip-price">{formatMoney(hovered.seat.priceCents)}</span>
            </div>
            <div>
              {hovered.seat.sectionLabel} · Row {hovered.seat.rowLabel}, Seat {hovered.seat.seatNumber}
            </div>
            <div className="seat-tooltip-note">{hovered.seat.sightlineNote}</div>
            <div className="seat-tooltip-status">
              <span
                style={{
                  color:
                    hovered.seat.status === 'AVAILABLE'
                      ? '#5ad4a4'
                      : hovered.seat.heldByUserId === currentUserId
                        ? '#f68d79'
                        : hovered.seat.status === 'HELD'
                          ? '#f3d28e'
                          : '#b8b2a5',
                }}
              >
                {hovered.seat.status === 'AVAILABLE'
                  ? 'Available'
                  : hovered.seat.heldByUserId === currentUserId
                    ? 'Held by you'
                    : hovered.seat.status === 'HELD'
                      ? 'Temporarily held'
                      : 'Sold'}
              </span>
              {hovered.seat.status === 'HELD' && hovered.seat.holdExpiresAt && (
                <span>{formatClock(hovered.seat.holdExpiresAt - nowMs)} left</span>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="map-legend">
        <div className="legend-group">
          <span className="legend-item">
            <span
              className="legend-box"
              style={{ background: '#fff', border: '1.6px solid #1d6f52' }}
            />
            Available
          </span>
          <span className="legend-item">
            <span className="legend-box" style={{ background: '#141310' }} />
            Selected
          </span>
          <span className="legend-item">
            <span
              className="legend-box"
              style={{ background: '#c93b22', border: '1px solid #8f2512' }}
            />
            Your Hold
          </span>
          <span className="legend-item">
            <span
              className="legend-box"
              style={{
                background:
                  'repeating-linear-gradient(45deg, #f7eed8, #f7eed8 3px, #d5a852 3px, #d5a852 4.5px)',
                border: '1px dashed #b6832c',
              }}
            />
            Held by Others
          </span>
          <span className="legend-item">
            <span
              className="legend-box"
              style={{ background: '#dfdbd1', border: '1px solid #b7b1a4' }}
            />
            Sold
          </span>
        </div>
        <span className="mono" style={{ fontSize: 11, color: '#7c776b' }}>
          Drag to pan · Scroll to zoom
        </span>
      </div>
    </section>
  );
}

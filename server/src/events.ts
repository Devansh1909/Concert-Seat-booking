import { EventEmitter } from 'node:events';
import type { AuditLogDTO, SeatUpdateEvent } from './types.js';

export type RealtimeMessage =
  | { type: 'seat_update'; payload: SeatUpdateEvent }
  | { type: 'audit'; payload: AuditLogDTO }
  | { type: 'heartbeat'; payload: { serverTime: number; seq: number } };

export class BookingEventBus {
  private emitter = new EventEmitter();
  private seq = 0;

  constructor(initialSeq = 0) {
    this.seq = initialSeq;
    this.emitter.setMaxListeners(5000);
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  currentSeq(): number {
    return this.seq;
  }

  emitSeatUpdate(event: Omit<SeatUpdateEvent, 'seq'>): SeatUpdateEvent {
    const full: SeatUpdateEvent = {
      ...event,
      seq: this.nextSeq(),
    };
    this.emitter.emit('message', { type: 'seat_update', payload: full } satisfies RealtimeMessage);
    return full;
  }

  emitAudit(entry: AuditLogDTO): void {
    this.emitter.emit('message', { type: 'audit', payload: entry } satisfies RealtimeMessage);
  }

  subscribe(listener: (msg: RealtimeMessage) => void): () => void {
    this.emitter.on('message', listener);
    return () => {
      this.emitter.off('message', listener);
    };
  }
}

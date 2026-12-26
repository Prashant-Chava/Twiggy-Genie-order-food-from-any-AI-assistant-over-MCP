import { EventEmitter } from 'node:events';
import { pool } from '../db/pool.js';
import { env } from '../config/env.js';
import type { OrderStatus } from '../domain/schemas.js';

export interface OrderStatusEvent {
  userId: string;
  orderId: string;
  status: OrderStatus;
  updatedAt: string;
}

const NEXT_STATUS: Partial<Record<OrderStatus, OrderStatus>> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'PREPARING',
  PREPARING: 'OUT_FOR_DELIVERY',
  OUT_FOR_DELIVERY: 'DELIVERED'
};

const emitter = new EventEmitter();
emitter.setMaxListeners(100);

export function emitOrderEvent(userId: string, orderId: string, status: OrderStatus, at: Date): void {
  const payload: OrderStatusEvent = {
    userId,
    orderId,
    status,
    updatedAt: at.toISOString()
  };
  emitter.emit(`order:${orderId}`, payload);
}

export function subscribeOrderEvents(
  orderId: string,
  listener: (event: OrderStatusEvent) => void
): () => void {
  const channel = `order:${orderId}`;
  emitter.on(channel, listener);
  return () => {
    emitter.off(channel, listener);
  };
}

/**
 * Advances all active orders whose `updated_at` is older than `stageMs`.
 * Because state is stored in Postgres (`orders.status` and `orders.updated_at`),
 * the simulator survives server restarts without losing progress.
 */
export async function tickOrderSimulator(
  stageMs: number = env.ORDER_STAGE_MS,
  now: Date = new Date()
): Promise<number> {
  const cutoff = new Date(now.getTime() - stageMs);
  const res = await pool.query<{ id: string; user_id: string; status: OrderStatus }>(
    `SELECT id, user_id, status
     FROM orders
     WHERE status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY')
       AND updated_at <= $1`,
    [cutoff]
  );

  let advanced = 0;
  for (const row of res.rows) {
    const next = NEXT_STATUS[row.status];
    if (!next) continue;
    const upd = await pool.query<{ id: string }>(
      `UPDATE orders
       SET status = $2, updated_at = $3
       WHERE id = $1 AND status = $4
       RETURNING id`,
      [row.id, next, now, row.status]
    );
    if (upd.rows.length > 0) {
      advanced++;
      emitOrderEvent(row.user_id, row.id, next, now);
    }
  }
  return advanced;
}

let timer: NodeJS.Timeout | null = null;

export function startOrderSimulator(stageMs: number = env.ORDER_STAGE_MS): void {
  if (timer) return;
  const intervalMs = Math.max(250, Math.min(stageMs, 2000));
  // Run immediately on startup so orders from before a restart catch up
  void tickOrderSimulator(stageMs).catch((err) => {
    console.error('Simulator startup tick error:', err);
  });
  timer = setInterval(() => {
    void tickOrderSimulator(stageMs).catch((err) => {
      console.error('Simulator tick error:', err);
    });
  }, intervalMs);
  timer.unref();
}

export function stopOrderSimulator(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

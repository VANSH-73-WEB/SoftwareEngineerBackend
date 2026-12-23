import { PoolClient } from 'pg';
import { pool, tx, Q } from '../db';
import { redis, GEO_KEY } from '../redis';
import { bus, orderChannel } from '../bus';
import { AuthUser } from '../auth';
import { AppError, forbidden, notFound, conflict } from '../errors';
import { haversineKm, AVG_SPEED_KMH } from '../geo';

export const NEXT: Record<string, string[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function mapOrder(r: any) {
  return {
    id: r.id, status: r.status, total: Number(r.total), payment_status: r.payment_status,
    customer_id: r.customer_id, restaurant_id: r.restaurant_id, rider_id: r.rider_id, items: r.items,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, drop: { lat: r.drop_lat, lng: r.drop_lng },
    created_at: r.created_at, updated_at: r.updated_at,
  };
}
export type OrderDto = ReturnType<typeof mapOrder>;

export function canView(o: { customer_id: string; restaurant_id: string; rider_id: string | null }, u: AuthUser) {
  return u.role === 'admin' || o.customer_id === u.sub || o.restaurant_id === u.sub || o.rider_id === u.sub;
}

export async function enqueueDispatch(db: Q, orderId: string, delayMs = 0) {
  await db.query(
    `INSERT INTO dispatch_jobs(order_id, run_at) VALUES ($1, now() + ($2 || ' milliseconds')::interval)
     ON CONFLICT (order_id) WHERE status = 'PENDING' DO NOTHING`, [orderId, String(delayMs)]);
}

export async function loadOrder(id: string): Promise<any | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  return r.rows[0] || null;
}

export async function etaFor(o: OrderDto) {
  if (!o.rider_id || ['DELIVERED', 'CANCELLED'].includes(o.status)) return { eta_minutes: null, rider_location: null };
  const pos = await redis.geopos(GEO_KEY, o.rider_id);
  if (!pos[0]) return { eta_minutes: null, rider_location: null };
  const rl = { lng: Number(pos[0][0]), lat: Number(pos[0][1]) };
  const km = o.status === 'PICKED_UP' ? haversineKm(rl, o.drop) : haversineKm(rl, o.pickup) + haversineKm(o.pickup, o.drop);
  return { eta_minutes: Math.max(1, Math.ceil((km / AVG_SPEED_KMH) * 60)), rider_location: rl };
}

export async function snapshot(row: any) {
  const o = mapOrder(row);
  return { ...o, ...(await etaFor(o)) };
}

export async function emitStatus(row: any) {
  const s = await snapshot(row);
  bus.emit(orderChannel(row.id), { type: 'status', order_id: row.id, status: row.status, rider_id: row.rider_id, eta_minutes: s.eta_minutes, rider_location: s.rider_location });
}

function checkPermission(o: any, to: string, u: AuthUser) {
  const mine = (id: string) => id === u.sub;
  switch (u.role) {
    case 'admin': return;
    case 'restaurant':
      if (!mine(o.restaurant_id)) throw forbidden('Not your restaurant order');
      if (!['ACCEPTED', 'READY', 'CANCELLED'].includes(to)) throw forbidden('Restaurants may only accept, mark ready or cancel');
      return;
    case 'rider':
      if (!o.rider_id || !mine(o.rider_id)) throw forbidden('Order is not assigned to you');
      if (!['PICKED_UP', 'DELIVERED'].includes(to)) throw forbidden('Riders may only mark picked up or delivered');
      return;
    case 'customer':
      if (!mine(o.customer_id)) throw forbidden('Not your order');
      if (to !== 'CANCELLED') throw forbidden('Customers may only cancel');
      if (!['PLACED', 'ACCEPTED'].includes(o.status)) throw conflict('CANCEL_NOT_ALLOWED', 'Order can no longer be cancelled by the customer');
      return;
  }
}

export async function changeStatus(orderId: string, to: string, user: AuthUser) {
  const { row, changed } = await tx(async (c: PoolClient) => {
    const r = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const o = r.rows[0];
    if (!o) throw notFound('Order not found');
    if (user.role !== 'admin' && !canView(o, user)) throw forbidden('Not your order');
    if (o.status === to) { checkPermission(o, to, user); return { row: o, changed: false }; } // idempotent repeat
    checkPermission(o, to, user);
    if (!NEXT[o.status]?.includes(to)) throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') throw conflict('PAYMENT_REQUIRED', 'Order is not paid yet');
    const u = await c.query(`UPDATE orders SET status=$2, status_changed_at=now(), updated_at=now() WHERE id=$1 RETURNING *`, [orderId, to]);
    if (to === 'READY') await enqueueDispatch(c, orderId);
    if (to === 'CANCELLED') await c.query(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='OFFERED'`, [orderId]);
    return { row: u.rows[0], changed: true };
  });
  if (changed) await emitStatus(row);
  return mapOrder(row);
}

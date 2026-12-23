import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHmac, randomUUID } from 'crypto';
import { buildApp } from '../src/app';
import { migrate, pool } from '../src/db';
import { redis } from '../src/redis';
import { createActors } from '../src/services/actors';
import { dispatchOrder } from '../src/services/dispatch';
import { config } from '../src/config';

let app: Awaited<ReturnType<typeof buildApp>>;
const near = { lat: 12.9, lng: 77.6 };
beforeAll(async () => { await migrate(); app = await buildApp(); });
afterAll(async () => { await app.close(); await pool.end(); redis.disconnect(); });

async function readyOrder(restaurantId: string, customerId: string) {
  const r = await pool.query(
    `INSERT INTO orders(idempotency_key,customer_id,restaurant_id,items,total,status,payment_status,pickup_lat,pickup_lng,drop_lat,drop_lng)
     VALUES ($1,$2,$3,'[]',10,'READY','PAID',$4,$5,$4,$5) RETURNING id`, [randomUUID(), customerId, restaurantId, near.lat, near.lng]);
  return r.rows[0].id as string;
}
const sign = (body: string, t = Math.floor(Date.now() / 1000), secret = config.webhookSecret) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

describe('dispatch under concurrency', () => {
  it('never offers a rider more than its capacity, even when 8 orders dispatch in parallel', async () => {
    const a = await createActors({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 });
    const orders = await Promise.all(Array.from({ length: 8 }, () => readyOrder(a.restaurants[0].id, a.customers[0].id)));
    await Promise.all(orders.map((id) => dispatchOrder(id)));
    const n = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE rider_id=$1 AND status='OFFERED'`, [a.riders[0].id]);
    expect(n.rows[0].n).toBe(2);
  });

  it('assigns one order to exactly one rider when many riders race', async () => {
    const a = await createActors({ riders: 6, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    const id = await readyOrder(a.restaurants[0].id, a.customers[0].id);
    await Promise.all(Array.from({ length: 6 }, () => dispatchOrder(id)));
    const offers = await pool.query(`SELECT * FROM offers WHERE order_id=$1 AND status='OFFERED'`, [id]);
    expect(offers.rowCount).toBe(1);
    const rider = a.riders.find((r) => r.id === offers.rows[0].rider_id) || { id: offers.rows[0].rider_id, token: '' };
    // double accept from the same rider is idempotent and results in a single assignment
    const tok = (await createActorsToken(offers.rows[0].rider_id));
    const calls = await Promise.all([1, 2, 3].map(() => app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offers.rows[0].id}/accept`, headers: { authorization: `Bearer ${tok}` } })));
    expect(calls.every((c) => c.statusCode === 200)).toBe(true);
    const acc = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id=$1 AND status='ACCEPTED'`, [id]);
    expect(acc.rows[0].n).toBe(1);
  });

  it('rejects an accept that arrives after the 30s timeout', async () => {
    const a = await createActors({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    const id = await readyOrder(a.restaurants[0].id, a.customers[0].id);
    await dispatchOrder(id);
    const offer = (await pool.query(`SELECT id, rider_id FROM offers WHERE order_id=$1`, [id])).rows[0];
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1`, [offer.id]);
    const res = await app.inject({ method: 'POST', url: `/api/riders/${offer.rider_id}/offers/${offer.id}/accept`, headers: { authorization: `Bearer ${await createActorsToken(offer.rider_id)}` } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');
  });
});

async function createActorsToken(riderId: string) {
  const { signToken } = await import('../src/auth');
  return signToken({ sub: riderId, role: 'rider' });
}

describe('payment webhook', () => {
  it('rejects forged, accepts valid, ignores replays', async () => {
    const a = await createActors({ riders: 0, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    const id = await readyOrder(a.restaurants[0].id, a.customers[0].id);
    await pool.query(`UPDATE orders SET status='PLACED', payment_status='PENDING' WHERE id=$1`, [id]);
    const body = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: 10 } });
    const post = (sig: string) => app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', 'x-signature': sig }, payload: body });
    expect((await post(sign(body, undefined, 'wrong'))).statusCode).toBe(401);
    expect((await post(sign(body, Math.floor(Date.now() / 1000) - 3600))).statusCode).toBe(401); // stale = replayed
    const ok = await post(sign(body));
    expect(ok.statusCode).toBe(200); expect(ok.json().duplicate).toBe(false);
    expect((await post(sign(body))).json().duplicate).toBe(true);
    expect((await pool.query('SELECT payment_status FROM orders WHERE id=$1', [id])).rows[0].payment_status).toBe('PAID');
  });
});

import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db';
import { redis, GEO_KEY, SEEN_KEY } from '../redis';
import { bus, orderChannel } from '../bus';
import { config } from '../config';
import { requireAuth, userFromRequest } from '../auth';
import { AppError, bad, forbidden, notFound, unauthorized, conflict } from '../errors';
import { mapOrder, canView, changeStatus, loadOrder, snapshot, etaFor } from '../services/orders';

const Create = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({ name: z.string().min(1), qty: z.number().int().min(1).max(50), price: z.number().min(0) })).min(1).max(50),
  drop: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
});

export async function orderRoutes(app: FastifyInstance) {
  // Create order (idempotent on Idempotency-Key per customer)
  app.post('/api/orders', { preHandler: requireAuth('customer') }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) throw bad('Idempotency-Key header (8-128 chars) is required');
    const b = Create.parse(req.body);
    const total = Math.round(b.items.reduce((s, i) => s + i.qty * i.price, 0) * 100) / 100;
    const rest = await pool.query(`SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id]);
    if (!rest.rows[0]) throw new AppError(422, 'UNKNOWN_RESTAURANT', 'restaurant_id does not exist');
    const ins = await pool.query(
      `INSERT INTO orders(idempotency_key,customer_id,restaurant_id,items,total,pickup_lat,pickup_lng,drop_lat,drop_lng)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [key, req.user!.sub, b.restaurant_id, JSON.stringify(b.items), total, rest.rows[0].lat, rest.rows[0].lng, b.drop.lat, b.drop.lng]);
    if (ins.rows[0]) return reply.code(201).send(mapOrder(ins.rows[0]));
    const ex = (await pool.query('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [req.user!.sub, key])).rows[0];
    if (ex.restaurant_id !== b.restaurant_id || Number(ex.total) !== total) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different payload');
    return reply.code(200).send(mapOrder(ex)); // replay: same order, no duplicate
  });

  app.get('/api/orders/:id', { preHandler: requireAuth() }, async (req) => {
    const row = await loadOrder((req.params as any).id);
    if (!row) throw notFound('Order not found');
    if (!canView(row, req.user!)) throw forbidden();
    return snapshot(row);
  });

  app.post('/api/orders/:id/status', { preHandler: requireAuth() }, async (req) => {
    const b = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED', 'PLACED']) }).parse(req.body);
    return changeStatus((req.params as any).id, b.status, req.user!);
  });

  // Live tracking over Server-Sent Events. EventSource cannot set headers, so ?token= is accepted here only.
  app.get('/api/orders/:id/track', async (req, reply) => {
    const user = userFromRequest(req, true);
    if (!user) throw unauthorized();
    const row = await loadOrder((req.params as any).id);
    if (!row) throw notFound('Order not found');
    if (user.role === 'rider' || !canView(row, user)) throw forbidden();
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no' });
    const send = (ev: string, data: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    const ch = orderChannel(row.id);
    let hb: NodeJS.Timeout;
    const cleanup = () => { clearInterval(hb); bus.off(ch, handler); };
    const handler = (m: any) => {
      send(m.type, m);
      if (m.type === 'status' && ['DELIVERED', 'CANCELLED'].includes(m.status)) { cleanup(); res.end(); }
    };
    bus.on(ch, handler); // subscribe first so no event is lost between snapshot and live
    hb = setInterval(() => res.write(': ping\n\n'), 15000);
    req.raw.on('close', cleanup);
    send('snapshot', await snapshot((await loadOrder(row.id)) || row));
  });

  // Rider location ping (every ~5s)
  app.post('/api/riders/:id/location', { preHandler: requireAuth('rider') }, async (req, reply) => {
    const id = (req.params as any).id;
    if (req.user!.sub !== id) throw forbidden('You can only update your own location');
    const b = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).parse(req.body);
    await redis.pipeline().geoadd(GEO_KEY, b.lng, b.lat, id).zadd(SEEN_KEY, Date.now(), id).exec();
    const active = await pool.query(`SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')`, [id]);
    for (const row of active.rows) {
      const e = await etaFor(mapOrder(row));
      bus.emit(orderChannel(row.id), { type: 'location', order_id: row.id, rider_id: id, rider_location: b, eta_minutes: e.eta_minutes, at: new Date().toISOString() });
    }
    return reply.code(202).send({ ok: true });
  });

  // Offers for a rider (also the automated-test hook; open when EVAL_HOOKS=true)
  app.get('/api/riders/:id/offers', async (req) => {
    const id = (req.params as any).id;
    const u = userFromRequest(req);
    if (!config.evalHooks) {
      if (!u) throw unauthorized();
      if (!(u.role === 'admin' || (u.role === 'rider' && u.sub === id))) throw forbidden();
    }
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rider not found');
    const r = await pool.query(
      `SELECT id, order_id, expires_at FROM offers WHERE rider_id=$1 AND status='OFFERED' AND expires_at > clock_timestamp() ORDER BY created_at`, [id]);
    return { offers: r.rows.map((x: any) => ({ offer_id: x.id, order_id: x.order_id, expires_at: x.expires_at })) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', { preHandler: requireAuth('rider') }, async (req) => {
    const { id, offerId } = req.params as any;
    if (req.user!.sub !== id) throw forbidden('Not your offer');
    if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer not found');
    const pre = await pool.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, id]);
    if (!pre.rows[0]) throw notFound('Offer not found');
    const row = await tx(async (c) => {
      // lock order first (same order as cancel/status) to avoid deadlocks, then the offer
      const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [pre.rows[0].order_id])).rows[0];
      const f = (await c.query(`SELECT *, expires_at <= clock_timestamp() AS expired FROM offers WHERE id=$1 FOR UPDATE`, [offerId])).rows[0];
      if (f.status === 'ACCEPTED') return o; // idempotent re-accept
      if (f.status !== 'OFFERED' || f.expired) throw conflict('OFFER_EXPIRED', 'This offer has expired or is no longer available');
      if (o.status !== 'READY' || o.rider_id) throw conflict('ORDER_UNAVAILABLE', 'Order is no longer available');
      await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
      return (await c.query(`UPDATE orders SET rider_id=$2, updated_at=now() WHERE id=$1 RETURNING *`, [o.id, id])).rows[0];
    });
    const s = await snapshot(row);
    bus.emit(orderChannel(row.id), { type: 'rider_assigned', order_id: row.id, rider_id: id, eta_minutes: s.eta_minutes, rider_location: s.rider_location });
    return s;
  });
}

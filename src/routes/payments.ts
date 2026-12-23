import { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { tx } from '../db';
import { config } from '../config';
import { AppError, bad, notFound } from '../errors';
import { emitStatus } from '../services/orders';

const Event = z.object({ id: z.string().min(1), type: z.string(), data: z.object({ order_id: z.string().uuid(), amount: z.number() }).partial({ amount: true }) });

export function verifySignature(raw: string, header: string | undefined, secret: string, toleranceSec = 300) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => { const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()]; }));
  const t = Number(parts.t), v1 = parts.v1;
  if (!t || !v1 || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false; // stale => replayed
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', async (req) => {
    if (!verifySignature(req.rawBody ?? '', req.headers['x-signature'] as string | undefined, config.webhookSecret))
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature missing, invalid or too old');
    const ev = Event.parse(req.body);
    if (ev.type !== 'payment.succeeded') return { received: true, ignored: true };
    const res = await tx(async (c) => {
      const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [ev.data.order_id])).rows[0];
      if (!o) throw notFound('Order not found');
      if (ev.data.amount !== undefined && Math.round(ev.data.amount * 100) !== Math.round(Number(o.total) * 100)) throw bad('Amount does not match order total');
      // Event id is stored in the same transaction, so a processed id can never be applied twice.
      const ins = await c.query('INSERT INTO webhook_events(id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [ev.id]);
      if (!ins.rows[0]) return { duplicate: true as const, row: o };
      const row = o.payment_status === 'PAID' ? o
        : (await c.query(`UPDATE orders SET payment_status='PAID', updated_at=now() WHERE id=$1 RETURNING *`, [o.id])).rows[0];
      return { duplicate: false as const, row };
    });
    if (!res.duplicate) await emitStatus(res.row);
    return { received: true, duplicate: res.duplicate };
  });
}

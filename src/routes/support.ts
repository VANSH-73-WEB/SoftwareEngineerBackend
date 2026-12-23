import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db';
import { requireAuth } from '../auth';
import { forbidden, notFound } from '../errors';
import { answer } from '../services/support';
import { loadOrder } from '../services/orders';

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', { preHandler: requireAuth('customer', 'admin') }, async (req) => {
    const b = z.object({ question: z.string().min(1).max(500), order_id: z.string().uuid().optional() }).parse(req.body);
    let orderId = b.order_id;
    if (!orderId) {
      const r = await pool.query(`SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1`, [req.user!.sub]);
      orderId = r.rows[0]?.id;
      if (!orderId) return { answer: 'You have no orders yet, so there is nothing to track.', order_id: null, delay_reason: 'NONE', tool_calls: [], mode: 'rules' };
    }
    const row = await loadOrder(orderId);
    if (!row) throw notFound('Order not found');
    if (req.user!.role !== 'admin' && row.customer_id !== req.user!.sub) throw forbidden('Not your order');
    return { order_id: orderId, ...(await answer(b.question, orderId)) };
  });
}

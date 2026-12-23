import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db';
import { redis, SEEN_KEY } from '../redis';
import { config } from '../config';
import { requireAuth } from '../auth';
import { createActors } from '../services/actors';
import { mapOrder } from '../services/orders';

export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/admin/orders', { preHandler: requireAuth('admin') }, async (req) => {
    const q = z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    const r = q.status
      ? await pool.query('SELECT * FROM orders WHERE status=$1 ORDER BY created_at DESC LIMIT $2', [q.status, q.limit])
      : await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT $1', [q.limit]);
    return { orders: r.rows.map(mapOrder) };
  });
  app.get('/api/admin/riders', { preHandler: requireAuth('admin') }, async () => {
    const online = await redis.zrangebyscore(SEEN_KEY, Date.now() - config.riderOfflineMs, '+inf');
    return { online_riders: online.length, rider_ids: online };
  });

  if (config.evalHooks) {
    // Test hook for the automated evaluation: creates actors with tokens and puts riders online.
    app.post('/api/eval/actors', async (req, reply) => {
      const b = z.object({
        riders: z.number().int().min(0).max(1000).default(0), restaurants: z.number().int().min(0).max(1000).default(0),
        customers: z.number().int().min(0).max(1000).default(0),
        near: z.object({ lat: z.number(), lng: z.number() }), rider_capacity: z.number().int().min(1).max(10).default(2),
      }).parse(req.body);
      return reply.code(200).send(await createActors(b));
    });
  }
}

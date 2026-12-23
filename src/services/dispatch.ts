import { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { redis, GEO_KEY, SEEN_KEY } from '../redis';
import { config } from '../config';
import { enqueueDispatch } from './orders';

/**
 * Try to create an offer for `riderId`. The rider row is locked FOR UPDATE, so concurrent workers
 * serialise per rider and the capacity check (assigned + live offers) cannot be raced.
 * The partial unique index offers_one_active guarantees one live offer per order.
 */
async function tryOffer(orderId: string, riderId: string): Promise<string | null> {
  return tx(async (c: PoolClient) => {
    const rider = await c.query(`SELECT capacity FROM users WHERE id=$1 AND role='rider' FOR UPDATE`, [riderId]);
    if (!rider.rows[0]) return null;
    const load = await c.query(
      `SELECT (SELECT count(*) FROM orders WHERE rider_id=$1 AND status NOT IN ('DELIVERED','CANCELLED'))
            + (SELECT count(*) FROM offers WHERE rider_id=$1 AND status='OFFERED' AND expires_at > clock_timestamp()) AS n`, [riderId]);
    if (Number(load.rows[0].n) >= rider.rows[0].capacity) return null;
    const o = await c.query(`SELECT status, rider_id FROM orders WHERE id=$1`, [orderId]);
    if (!o.rows[0] || o.rows[0].status !== 'READY' || o.rows[0].rider_id) return null;
    const ins = await c.query(
      `INSERT INTO offers(order_id, rider_id, expires_at) VALUES ($1,$2, clock_timestamp() + ($3 || ' milliseconds')::interval)
       ON CONFLICT DO NOTHING RETURNING id`, [orderId, riderId, String(config.offerTtlMs)]);
    return ins.rows[0]?.id ?? null;
  });
}

/** Returns true when the job is finished, false when it should be retried later. */
export async function dispatchOrder(orderId: string): Promise<boolean> {
  const r = await pool.query('SELECT * FROM orders WHERE id=$1', [orderId]);
  const order = r.rows[0];
  if (!order || order.status !== 'READY' || order.rider_id) return true;
  const live = await pool.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='OFFERED' AND expires_at > clock_timestamp()`, [orderId]);
  if (live.rowCount) return true; // the expiry sweeper re-enqueues when it lapses
  const recent = await pool.query(`SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - interval '60 seconds'`, [orderId]);
  const skip = new Set(recent.rows.map((x: any) => x.rider_id));

  const found: any[] = await (redis as any).geosearch(GEO_KEY, 'FROMLONLAT', order.pickup_lng, order.pickup_lat,
    'BYRADIUS', config.dispatchRadiusKm, 'km', 'ASC', 'COUNT', 60, 'WITHDIST');
  if (!found.length) return false;
  const seen = await redis.zmscore(SEEN_KEY, ...found.map((f) => f[0]));
  const cutoff = Date.now() - config.riderOfflineMs;
  for (let i = 0; i < found.length; i++) {
    const id = found[i][0];
    if (skip.has(id) || !seen[i] || Number(seen[i]) < cutoff) continue; // offline riders are never offered work
    const offerId = await tryOffer(orderId, id);
    if (offerId) return true;
  }
  return false;
}

/** Expire stale offers, drop offline riders from the GEO index, re-enqueue affected orders. */
export async function sweep() {
  const ex = await pool.query(`UPDATE offers SET status='EXPIRED' WHERE status='OFFERED' AND expires_at <= clock_timestamp() RETURNING order_id`);
  for (const row of ex.rows) await enqueueDispatch(pool, row.order_id);
  const stale = await redis.zrangebyscore(SEEN_KEY, '-inf', Date.now() - config.riderOfflineMs);
  if (stale.length) { await redis.zrem(GEO_KEY, ...stale); await redis.zrem(SEEN_KEY, ...stale); }
}

async function claim(limit: number) {
  return tx(async (c) => {
    const r = await c.query(
      `SELECT id, order_id, attempts FROM dispatch_jobs WHERE status='PENDING' AND run_at <= now()
       ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
    if (r.rows.length) await c.query(`UPDATE dispatch_jobs SET status='RUNNING' WHERE id = ANY($1)`, [r.rows.map((x: any) => x.id)]);
    return r.rows;
  });
}

export async function workerTick() {
  await sweep();
  const jobs = await claim(30);
  await Promise.all(jobs.map(async (j: any) => {
    try {
      const done = await dispatchOrder(j.order_id);
      await pool.query(`UPDATE dispatch_jobs SET status='DONE' WHERE id=$1`, [j.id]);
      if (!done && j.attempts < 300) {
        await pool.query(
          `INSERT INTO dispatch_jobs(order_id, run_at, attempts) VALUES ($1, now() + interval '2 seconds', $2)
           ON CONFLICT (order_id) WHERE status='PENDING' DO NOTHING`, [j.order_id, j.attempts + 1]);
      }
    } catch (e) {
      console.error('dispatch job failed', j.order_id, e);
      await pool.query(`UPDATE dispatch_jobs SET status='PENDING', run_at=now()+interval '3 seconds', attempts=attempts+1 WHERE id=$1`, [j.id]).catch(() => {});
    }
  }));
}

export function startWorker() {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try { await workerTick(); } catch (e) { console.error('worker tick failed', e); } finally { running = false; }
  }, 400);
  return () => clearInterval(t);
}

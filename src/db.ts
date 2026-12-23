import { Pool, PoolClient } from 'pg';
import { config } from './config';

export const pool = new Pool({ connectionString: config.databaseUrl, max: Number(process.env.PG_POOL_MAX || 20) });
export type Q = { query: (text: string, params?: any[]) => Promise<any> };

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  lat double precision, lng double precision,
  capacity int NOT NULL DEFAULT 2,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL,
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL,
  status text NOT NULL DEFAULT 'PLACED',
  payment_status text NOT NULL DEFAULT 'PENDING',
  rider_id uuid REFERENCES users(id),
  pickup_lat double precision, pickup_lng double precision,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders(rider_id) WHERE status NOT IN ('DELIVERED','CANCELLED');
CREATE TABLE IF NOT EXISTS offers(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'OFFERED',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Hard guarantees: at most one live offer and one accepted offer per order
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_active ON offers(order_id) WHERE status = 'OFFERED';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, status);
CREATE TABLE IF NOT EXISTS dispatch_jobs(
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'PENDING'
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_jobs_one_pending ON dispatch_jobs(order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS dispatch_jobs_due ON dispatch_jobs(run_at) WHERE status = 'PENDING';
CREATE TABLE IF NOT EXISTS webhook_events(
  id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727)');
    await c.query(SCHEMA);
  } finally {
    await c.query('SELECT pg_advisory_unlock(727)').catch(() => {});
    c.release();
  }
}

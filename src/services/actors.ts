import { PoolClient } from 'pg';
import { tx } from '../db';
import { redis, GEO_KEY, SEEN_KEY } from '../redis';
import { signToken } from '../auth';
import { randomUUID } from 'crypto';

export async function createActors(p: { riders: number; restaurants: number; customers: number; near: { lat: number; lng: number }; rider_capacity: number }) {
  const jit = () => (Math.random() - 0.5) * 0.02; // roughly +-1.1 km
  const mk = async (c: PoolClient, role: string, cap = 2) => {
    const lat = p.near.lat + jit(), lng = p.near.lng + jit();
    const r = await c.query(
      `INSERT INTO users(email,password_hash,role,name,lat,lng,capacity) VALUES ($1,'!',$2,$3,$4,$5,$6) RETURNING id`,
      [`${role}-${randomUUID()}@eval.local`, role, `eval ${role}`, lat, lng, cap]);
    return { id: r.rows[0].id as string, token: signToken({ sub: r.rows[0].id, role: role as any }), lat, lng };
  };
  const out = await tx(async (c) => {
    const riders: any[] = [], restaurants: any[] = [], customers: any[] = [];
    for (let i = 0; i < p.riders; i++) riders.push(await mk(c, 'rider', p.rider_capacity));
    for (let i = 0; i < p.restaurants; i++) restaurants.push(await mk(c, 'restaurant'));
    for (let i = 0; i < p.customers; i++) customers.push(await mk(c, 'customer'));
    return { riders, restaurants, customers };
  });
  if (out.riders.length) {
    const pipe = redis.pipeline();
    const now = Date.now();
    for (const r of out.riders) { pipe.geoadd(GEO_KEY, r.lng, r.lat, r.id); pipe.zadd(SEEN_KEY, now, r.id); }
    await pipe.exec();
  }
  return {
    riders: out.riders.map((r) => ({ id: r.id, token: r.token, capacity: p.rider_capacity })),
    restaurants: out.restaurants.map((r) => ({ id: r.id, token: r.token })),
    customers: out.customers.map((r) => ({ id: r.id, token: r.token })),
  };
}

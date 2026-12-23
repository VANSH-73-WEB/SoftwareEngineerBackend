/* Load simulator: 100 riders, 300 orders in ~2 minutes, verifies zero double assignment and capacity.
   Usage: BASE=http://localhost:3000 SIM_SECONDS=120 npm run simulate   (server needs EVAL_HOOKS=true) */
import { createHmac, randomUUID } from 'crypto';

const BASE = process.env.BASE || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const SECS = Number(process.env.SIM_SECONDS || 120);
const N_ORDERS = Number(process.env.SIM_ORDERS || 300), N_RIDERS = Number(process.env.SIM_RIDERS || 100), CAP = 2;
const near = { lat: 28.367, lng: 79.43 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(method: string, path: string, token?: string, body?: any, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(BASE + path, { method, body: raw, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

async function main() {
  const a = (await api('POST', '/api/eval/actors', undefined, { riders: N_RIDERS, restaurants: 20, customers: 60, near, rider_capacity: CAP })).json;
  if (!a.riders) throw new Error('eval hook unavailable - start the server with EVAL_HOOKS=true');
  console.log(`actors ready: ${a.riders.length} riders, ${a.restaurants.length} restaurants, ${a.customers.length} customers`);

  const acceptedBy = new Map<string, Set<string>>(); // order -> riders that got a 200 accept
  const held = new Map<string, number>(); let maxHeld = 0, delivered = 0, stop = false;
  let acceptConflicts = 0;

  const riderLoop = async (r: any) => {
    const ping = async () => api('POST', `/api/riders/${r.id}/location`, r.token, { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 });
    let lastPing = 0;
    while (!stop) {
      if (Date.now() - lastPing > 5000) { await ping(); lastPing = Date.now(); }
      const offers = (await api('GET', `/api/riders/${r.id}/offers`, r.token)).json.offers || [];
      for (const o of offers) {
        const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (res.status !== 200) { acceptConflicts++; continue; }
        if (!acceptedBy.has(o.order_id)) acceptedBy.set(o.order_id, new Set());
        acceptedBy.get(o.order_id)!.add(r.id);
        held.set(r.id, (held.get(r.id) || 0) + 1); maxHeld = Math.max(maxHeld, held.get(r.id)!);
        (async () => { // pick up and deliver
          await sleep(1000 + Math.random() * 1000); await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'PICKED_UP' });
          await sleep(2000 + Math.random() * 2000); await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'DELIVERED' });
          held.set(r.id, held.get(r.id)! - 1); delivered++;
        })();
      }
      await sleep(700);
    }
  };
  const riders = a.riders.map(riderLoop);

  const placed: string[] = [];
  const customerFlow = async (i: number) => {
    const c = a.customers[i % a.customers.length], rest = a.restaurants[i % a.restaurants.length];
    const key = randomUUID();
    const body = { restaurant_id: rest.id, items: [{ name: 'Paneer', qty: 2, price: 150 }], drop: { lat: near.lat + 0.004, lng: near.lng + 0.004 } };
    const o = await api('POST', '/api/orders', c.token, body, { 'idempotency-key': key });
    const dup = await api('POST', '/api/orders', c.token, body, { 'idempotency-key': key }); // idempotency check
    if (o.status !== 201 || dup.json.id !== o.json.id) console.error('idempotency problem', o.status, dup.status);
    placed.push(o.json.id);
    const ev = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: o.json.id, amount: o.json.total } });
    const t = Math.floor(Date.now() / 1000);
    await api('POST', '/api/payments/webhook', undefined, ev, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${ev}`).digest('hex')}` });
    await api('POST', `/api/orders/${o.json.id}/status`, rest.token, { status: 'ACCEPTED' });
    await sleep(500 + Math.random() * 1500);
    await api('POST', `/api/orders/${o.json.id}/status`, rest.token, { status: 'READY' });
  };
  const flows: Promise<void>[] = [];
  const gap = (SECS * 1000) / N_ORDERS;
  for (let i = 0; i < N_ORDERS; i++) { flows.push(customerFlow(i)); await sleep(gap); }
  await Promise.all(flows);
  console.log(`all ${N_ORDERS} orders placed, waiting for deliveries...`);
  const deadline = Date.now() + 120000;
  while (delivered < N_ORDERS && Date.now() < deadline) await sleep(1000);
  stop = true; await Promise.all(riders);

  const doubles = [...acceptedBy.entries()].filter(([, s]) => s.size > 1);
  console.log('\n=== RESULT ===');
  console.log(`orders delivered:            ${delivered}/${N_ORDERS}`);
  console.log(`double-assigned orders:      ${doubles.length}`);
  console.log(`max orders held by 1 rider:  ${maxHeld} (capacity ${CAP})`);
  console.log(`rejected accept attempts:    ${acceptConflicts} (expected under contention)`);
  const ok = doubles.length === 0 && maxHeld <= CAP && delivered === N_ORDERS;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });

// Usage: node scripts/sign-webhook.mjs <order_id> <amount> [event_id]
// Prints a curl command that sends a correctly signed payment.succeeded webhook.
import { createHmac, randomUUID } from 'crypto';
const [orderId, amount, evId] = process.argv.slice(2);
if (!orderId || !amount) { console.error('usage: node scripts/sign-webhook.mjs <order_id> <amount> [event_id]'); process.exit(1); }
const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const base = process.env.BASE || 'http://localhost:3000';

const body = JSON.stringify({ id: evId || 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount: Number(amount) } });
const t = Math.floor(Date.now() / 1000);
const sig = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

console.log(`curl -s -X POST ${base}/api/payments/webhook -H 'content-type: application/json' -H 'X-Signature: ${sig}
  
  ' -d '${body}'`);

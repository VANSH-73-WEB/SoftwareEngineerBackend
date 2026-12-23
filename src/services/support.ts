import { pool } from '../db';
import { config } from '../config';
import { mapOrder, etaFor, loadOrder } from './orders';

// ---- Tools: the ONLY source of facts for the support assistant ----
export async function toolGetOrderStatus(orderId: string) {
  const row = await loadOrder(orderId);
  if (!row) return { error: 'order_not_found' };
  const o = mapOrder(row);
  const mins = Math.round((Date.now() - new Date(row.status_changed_at).getTime()) / 60000);
  return { order_id: o.id, status: o.status, payment_status: o.payment_status, total: o.total, rider_assigned: !!o.rider_id, minutes_in_current_status: mins };
}
export async function toolGetRiderLocation(orderId: string) {
  const row = await loadOrder(orderId);
  if (!row) return { error: 'order_not_found' };
  if (!row.rider_id) return { rider_assigned: false };
  const e = await etaFor(mapOrder(row));
  return { rider_assigned: true, rider_location: e.rider_location, eta_minutes: e.eta_minutes };
}
export async function toolGetDelayAnalysis(orderId: string) {
  const row = await loadOrder(orderId);
  if (!row) return { error: 'order_not_found' };
  const mins = Math.round((Date.now() - new Date(row.status_changed_at).getTime()) / 60000);
  const offer = await pool.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='OFFERED' AND expires_at > now()`, [orderId]);
  let reason = 'NONE', detail = 'No delay detected.';
  switch (row.status) {
    case 'PLACED':
      if (row.payment_status !== 'PAID') { reason = 'PAYMENT_PENDING'; detail = 'The payment has not been confirmed yet, so the restaurant cannot accept the order.'; }
      else { reason = 'RESTAURANT_NOT_ACCEPTED'; detail = `Paid ${mins} min ago, waiting for the restaurant to accept.`; }
      break;
    case 'ACCEPTED': reason = mins > 20 ? 'RESTAURANT_PREP_DELAY' : 'RESTAURANT_PREPARING'; detail = `Restaurant accepted ${mins} min ago and is preparing the food.`; break;
    case 'READY':
      if (!row.rider_id) { reason = offer.rowCount ? 'AWAITING_RIDER_ACCEPTANCE' : 'NO_RIDER_AVAILABLE'; detail = offer.rowCount ? 'A nearby rider has been offered the order and has not accepted yet.' : 'Food is ready but no free rider is nearby right now.'; }
      else { reason = 'RIDER_HEADING_TO_RESTAURANT'; detail = 'A rider is assigned and on the way to pick the food up.'; }
      break;
    case 'PICKED_UP': reason = 'IN_TRANSIT'; detail = 'The rider has the food and is heading to you.'; break;
    case 'DELIVERED': reason = 'NONE'; detail = 'Order was delivered.'; break;
    case 'CANCELLED': reason = 'CANCELLED'; detail = 'Order was cancelled.'; break;
  }
  return { status: row.status, delay_reason: reason, detail };
}

const TOOLS: Record<string, (id: string) => Promise<any>> = {
  get_order_status: toolGetOrderStatus, get_rider_location: toolGetRiderLocation, get_delay_analysis: toolGetDelayAnalysis,
};
const TOOL_DEFS = Object.keys(TOOLS).map((name) => ({
  name,
  description: { get_order_status: 'Current status, payment status and total of the order', get_rider_location: 'Live rider position and ETA for the order', get_delay_analysis: 'Why the order may be late, as a classified reason' }[name],
  input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
}));

async function llmAnswer(question: string, orderId: string, calls: any[]): Promise<string | null> {
  const messages: any[] = [{ role: 'user', content: `Customer question: ${question}\nOrder id: ${orderId}` }];
  const system = 'You are the support assistant of a food delivery app. Answer ONLY from tool results. Never invent a status, time or reason. If a tool does not give the info, say you do not know. Be brief and friendly.';
  for (let i = 0; i < 5; i++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: config.anthropicModel, max_tokens: 500, system, tools: TOOL_DEFS, messages }),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    if (j.stop_reason !== 'tool_use') return (j.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n') || null;
    messages.push({ role: 'assistant', content: j.content });
    const results = [];
    for (const b of j.content.filter((x: any) => x.type === 'tool_use')) {
      const out = TOOLS[b.name] ? await TOOLS[b.name](orderId) : { error: 'unknown_tool' }; // order id is forced to the authorised one
      calls.push({ tool: b.name, result: out });
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out) });
    }
    messages.push({ role: 'user', content: results });
  }
  return null;
}

export async function answer(question: string, orderId: string) {
  const calls: any[] = [];
  if (config.anthropicKey) {
    try {
      const text = await llmAnswer(question, orderId, calls);
      if (text) {
        const d = calls.find((c) => c.tool === 'get_delay_analysis')?.result ?? await toolGetDelayAnalysis(orderId);
        return { answer: text, delay_reason: d.delay_reason ?? 'UNKNOWN', tool_calls: calls, mode: 'llm' };
      }
    } catch (e) { console.error('LLM support failed, using rules', e); }
    calls.length = 0;
  }
  // Rule-based fallback: same tools, deterministic phrasing, nothing invented.
  const st = await toolGetOrderStatus(orderId), loc = await toolGetRiderLocation(orderId), d = await toolGetDelayAnalysis(orderId);
  calls.push({ tool: 'get_order_status', result: st }, { tool: 'get_rider_location', result: loc }, { tool: 'get_delay_analysis', result: d });
  const asksLate = /late|delay|slow|long|why/i.test(question);
  let text = `Your order is ${st.status}.`;
  if ((loc as any).eta_minutes) text += ` Your rider is on the way, ETA about ${(loc as any).eta_minutes} min.`;
  if (asksLate || d.delay_reason !== 'NONE') text += ` ${d.detail}`;
  return { answer: text, delay_reason: d.delay_reason, tool_calls: calls, mode: 'rules' };
}

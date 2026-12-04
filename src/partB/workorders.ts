// Step 3: draft work orders. Code decides who, where, what, urgency and money. The AI only rewrites
// the wording into plain English, and every meter ID and number in its text is checked against the facts.
import { LlmUnavailable, parseJsonObject, type LlmFn } from '../shared/llm.ts';
import { logEvent } from '../shared/log.ts';
import type { Owner } from './analyze.ts';
import type { Group } from './group.ts';

export type WorkOrder = {
  id: string;
  owner: Owner;
  urgency: Group['urgency'];
  title: string;
  groups: string[];
  buildings: string[];
  meters: string[];
  facts: Record<string, unknown>; // everything the text may refer to
  body: string;
  body_source: 'ai' | 'template';
  status: 'draft' | 'approved' | 'rejected';
  review: null | { by: string; at: string; action: 'approved' | 'edited_and_approved' | 'rejected'; reason?: string; original_body?: string };
};

const EFFECT_TEXT: Record<string, string> = {
  lost_revenue: 'the bill is too low (lost revenue)',
  overbill_risk: 'the bill is too high (a resident may dispute it; we may owe a credit)',
  bill_held: 'the meter total cannot be used, so the bill has to be estimated or held',
  plausible: 'the bill still looks right; the meter or sensor fault needs fixing before it gets worse',
  catch_up: 'no billing problem',
  no_bill_effect: 'no effect on the bill (energy efficiency and comfort only)',
};

export function draftWorkOrders(groups: Group[]): WorkOrder[] {
  const orders: WorkOrder[] = [];
  // One work order per shared-cause group.
  for (const g of groups.filter((x) => x.kind === 'shared_cause')) {
    if (g.effect === 'catch_up' && g.owner !== 'developer') continue;
    orders.push(order(g.owner, g.urgency, g.title, [g]));
  }
  // Single meters: one visit list per building and owner (one job for the team that goes there).
  const singles = groups.filter((x) => x.kind === 'single_meter' && !(x.effect === 'catch_up' || (x.rules.length === 1 && x.rules[0] === 'U1' && x.effect === 'plausible')));
  const byKey = new Map<string, Group[]>();
  for (const g of singles) {
    const k = `${g.buildings[0]}|${g.owner}`;
    byKey.set(k, [...(byKey.get(k) ?? []), g]);
  }
  for (const [k, gs] of byKey) {
    const [bid, owner] = k.split('|') as [string, Owner];
    const urgency = gs.some((g) => g.urgency === 'today') ? 'today' : gs.some((g) => g.urgency === 'this week') ? 'this week' : 'when convenient';
    orders.push(order(owner, urgency, `${bid}: ${gs.length} individual meter fault${gs.length > 1 ? 's' : ''} for the ${owner}`, gs));
  }
  const rankU = { today: 0, 'this week': 1, 'when convenient': 2 };
  orders.sort((a, b) => rankU[a.urgency] - rankU[b.urgency] || (b.facts.aed_total_so_far as number) - (a.facts.aed_total_so_far as number));
  orders.forEach((o, i) => (o.id = `WO-${String(i + 1).padStart(2, '0')}`));
  return orders;
}

function order(owner: Owner, urgency: Group['urgency'], title: string, gs: Group[]): WorkOrder {
  const facts = {
    owner, urgency,
    aed_per_night: round(gs.reduce((s, g) => s + g.aedPerNight, 0)),
    aed_total_so_far: round(gs.reduce((s, g) => s + g.aedTotal, 0)),
    items: gs.map((g) => ({
      group: g.id, building: g.buildings.join(', '), title: g.title, cause: g.cause, confidence: g.confidence,
      money: EFFECT_TEXT[g.effect], aed_per_night: g.aedPerNight, aed_total_so_far: g.aedTotal,
      evidence: g.evidence,
      meters: g.cases.map((c) => ({
        meter: c.meter.meter_id, unit: c.meter.unit, floor: c.meter.floor, gateway: c.meter.gateway_id,
        rules: c.rules.join('+'), nights_in_a_row: c.nightsInARow,
      })),
    })),
  };
  const wo: WorkOrder = {
    id: '', owner, urgency, title, groups: gs.map((g) => g.id), buildings: [...new Set(gs.flatMap((g) => g.buildings))],
    meters: gs.flatMap((g) => g.cases.map((c) => c.meter.meter_id)), facts, body: '', body_source: 'template',
    status: 'draft', review: null,
  };
  wo.body = templateBody(wo);
  return wo;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function templateBody(wo: WorkOrder): string {
  const f = wo.facts as any;
  const lines = [`To: ${wo.owner}. Urgency: ${wo.urgency}.`, ''];
  for (const it of f.items) {
    lines.push(`${it.title}`);
    lines.push(`What to check: ${it.cause}`);
    lines.push(`Where: ${it.meters.map((m: any) => `${m.unit} floor ${m.floor} (${m.meter}, gateway ${m.gateway})`).join('; ')}.`);
    lines.push(`Why it matters: ${it.money}${it.aed_total_so_far > 0 ? `, about AED ${it.aed_per_night} per night, AED ${it.aed_total_so_far} so far` : ''}. Confidence: ${it.confidence}.`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

// ---------- fact check for AI text ----------
const ID_RE = /\b(?:MTR-[A-Z0-9]+|GW-[A-Z0-9]+|BLK-[A-Z0-9]+|[A-Z]{1,2}-\d{2,4}|G\d{2}|WO-\d{2})\b/g;
const NUM_RE = /\d[\d,]*(?:\.\d+)?/g;
const normNum = (s: string) => String(Number(s.replace(/,/g, '')));

/** Returns problems: IDs or numbers in the text that do not appear in the facts. */
export function factCheck(text: string, facts: unknown): string[] {
  const src = JSON.stringify(facts);
  const ids = new Set(src.match(ID_RE) ?? []);
  const nums = new Set((src.match(NUM_RE) ?? []).map(normNum));
  const problems: string[] = [];
  for (const id of text.match(ID_RE) ?? []) if (!ids.has(id)) problems.push(`unknown id ${id}`);
  const withoutIds = text.replace(ID_RE, ' ');
  for (const n of withoutIds.match(NUM_RE) ?? []) if (!nums.has(normNum(n))) problems.push(`number not in data: ${n}`);
  return [...new Set(problems)];
}

const SYSTEM = `You rewrite draft work orders for a chilled-water billing team into clear, plain English for the person who will do the work.
Rules:
- Use ONLY the facts given. Do not add any meter, unit, floor, gateway, number, date, cause or amount that is not in the facts.
- Keep every meter ID, unit, floor and amount you mention exactly as written in the facts.
- For each work order: start with what to do, then where (building, floor, meter IDs), then why it matters (money effect and amount if any), then urgency. Short paragraphs or bullet lines. Say the confidence honestly; where the facts say we cannot tell, say so.
- Also write a 3-4 sentence morning headline for a non-technical manager, using only the totals and groups given.
Return JSON: { "work_orders": [ { "id": "...", "body": "..." } ], "headline": "..." }`;

const SCHEMA = {
  type: 'object',
  properties: {
    work_orders: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, body: { type: 'string' } }, required: ['id', 'body'] } },
    headline: { type: 'string' },
  },
  required: ['work_orders', 'headline'],
};

/** AI wording with fact check; anything that fails keeps the template text. */
export async function polishWithAi(orders: WorkOrder[], headlineFacts: unknown, llm: LlmFn | null, logFile: string): Promise<{ headline: string | null }> {
  if (!llm) return { headline: null };
  try {
    const res = await llm({
      label: 'partB.workorders', system: SYSTEM, schema: SCHEMA,
      parts: [{ text: JSON.stringify({ totals: headlineFacts, work_orders: orders.map((o) => ({ id: o.id, title: o.title, facts: o.facts })) }) }],
    });
    const out = parseJsonObject(res.text) as any;
    logEvent(logFile, 'llm_call', { step: 'workorders', source: res.source, ms: res.ms, usage: res.usage });
    for (const o of orders) {
      const body = out?.work_orders?.find((w: any) => w?.id === o.id)?.body;
      if (typeof body !== 'string' || !body.trim()) { logEvent(logFile, 'ai_text_missing', { id: o.id }); continue; }
      const problems = factCheck(body, { id: o.id, ...o.facts });
      if (problems.length) { logEvent(logFile, 'ai_text_rejected', { id: o.id, problems, body }); continue; }
      o.body = body.trim();
      o.body_source = 'ai';
    }
    const headline = typeof out?.headline === 'string' ? out.headline.trim() : '';
    const hp = factCheck(headline, headlineFacts);
    if (!headline || hp.length) { logEvent(logFile, 'ai_text_rejected', { id: 'headline', problems: hp, headline }); return { headline: null }; }
    return { headline };
  } catch (e) {
    logEvent(logFile, 'llm_error', { step: 'workorders', error: String(e) });
    if (!(e instanceof LlmUnavailable)) throw e;
    return { headline: null };
  }
}

/** Human review decision. Rules: a reviewer name always; a reason to reject; new text to edit. */
export function applyReview(o: WorkOrder, action: 'approve' | 'reject' | 'edit', by: string, extra: { reason?: string; text?: string } = {}) {
  if (!by.trim()) throw new Error('Reviewer name is required (--by)');
  if (o.status !== 'draft') throw new Error(`${o.id} is already ${o.status}`);
  if (action === 'reject' && !extra.reason?.trim()) throw new Error('A reason is required to reject');
  if (action === 'edit' && !extra.text?.trim()) throw new Error('New text is required to edit');
  const at = new Date().toISOString();
  if (action === 'approve') { o.status = 'approved'; o.review = { by, at, action: 'approved' }; }
  if (action === 'reject') { o.status = 'rejected'; o.review = { by, at, action: 'rejected', reason: extra.reason!.trim() }; }
  if (action === 'edit') { o.review = { by, at, action: 'edited_and_approved', original_body: o.body }; o.body = extra.text!.trim(); o.status = 'approved'; }
}

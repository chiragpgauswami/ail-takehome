import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.ts';
import { SAMPLE_B } from '../src/shared/paths.ts';
import { loadNight, parseCsv } from '../src/partB/data.ts';
import { buildCases } from '../src/partB/analyze.ts';
import { groupCases } from '../src/partB/group.ts';
import { applyReview, draftWorkOrders, factCheck, polishWithAi } from '../src/partB/workorders.ts';

const d = loadNight(SAMPLE_B);
const cases = buildCases(d);
const groups = groupCases(d, cases);
const byMeter = (id: string) => cases.find((c) => c.meter.meter_id === id)!;
const groupOf = (id: string) => groups.find((g) => g.cases.some((c) => c.meter.meter_id === id))!;

test('CSV parser keeps commas inside quotes', () => {
  assert.deepEqual(parseCsv('a,b\n1,"x, ""y"""\n'), [{ a: '1', b: 'x, "y"' }]);
});

test('every flag ends up in exactly one group', () => {
  const ids = groups.flatMap((g) => g.cases.flatMap((c) => c.flags.map((f) => f.flag_id)));
  assert.equal(ids.length, d.flags.length);
  assert.equal(new Set(ids).size, d.flags.length);
});

test('Block D warm supply on most floors is one plant problem with no bill effect', () => {
  const g = groupOf('MTR-D0403');
  assert.equal(g.kind, 'shared_cause');
  assert.equal(g.owner, 'plant operator');
  assert.equal(g.cases.length, 20);
  assert.equal(g.effect, 'no_bill_effect');
});

test('Block E stale readings group on their gateway; the meter on another gateway stays separate', () => {
  const g = groupOf('MTR-E0302');
  assert.equal(g.cases.length, 12);
  assert.ok(g.evidence.join(' ').includes('GW-E3'));
  assert.notEqual(groupOf('MTR-E0605').id, g.id);
});

test('Block B swapped sensors are found as one installation batch (below the dashboard 10% call-out)', () => {
  const g = groupOf('MTR-B0304');
  assert.equal(g.cases.length, 9);
  assert.equal(g.inDashboardCallout, false);
  assert.equal(g.effect, 'lost_revenue');
});

test('money: frozen meter = typical night x nights; catch-up after missed reads = no money at risk', () => {
  const e = byMeter('MTR-E0302');
  assert.equal(e.money.effect, 'bill_held');
  assert.equal(e.money.aedTotal, Math.round(e.meter.typical_kwh_per_night * 0.5 * 3 * 100) / 100);
  const u = byMeter('MTR-B0505');
  assert.equal(u.money.effect, 'catch_up');
  assert.equal(u.money.aedTotal, 0);
  assert.deepEqual(u.money.missedNights, ['2026-11-23', '2026-11-24', '2026-11-25']);
});

test('rules that do not affect the bill are ranked after every group that does', () => {
  const firstNoBill = groups.findIndex((g) => g.aedTotal === 0);
  assert.ok(groups.slice(firstNoBill).every((g) => g.aedTotal === 0));
});

test('fact check rejects a meter or number that is not in the data', () => {
  const facts = { meters: ['MTR-A0107'], aed: 12.5, floor: 1 };
  assert.deepEqual(factCheck('Check MTR-A0107 on floor 1 (AED 12.5).', facts), []);
  assert.ok(factCheck('Check MTR-A9999 too.', facts).some((p) => p.includes('MTR-A9999')));
  assert.ok(factCheck('About AED 400 lost.', facts).some((p) => p.includes('400')));
});

test('AI wording that invents a number is thrown away and the template is kept', async () => {
  const orders = draftWorkOrders(groups);
  const llm = async () => ({
    text: JSON.stringify({ work_orders: [{ id: orders[0].id, body: 'Fix MTR-Z0001, AED 99999 lost.' }], headline: 'All fine.' }),
    source: 'live' as const, usage: null, ms: 0,
  });
  const before = orders[0].body;
  await polishWithAi(orders, { night: d.night }, llm, 'partB/test.jsonl');
  assert.equal(orders[0].body, before);
  assert.equal(orders[0].body_source, 'template');
});

test('review: name required, reason required to reject, edit keeps the original text', () => {
  const [a, b, c] = draftWorkOrders(groups);
  assert.throws(() => applyReview(a, 'approve', ''), /Reviewer name/);
  assert.throws(() => applyReview(a, 'reject', 'Lina'), /reason/);
  applyReview(a, 'approve', 'Lina');
  assert.equal(a.status, 'approved');
  assert.throws(() => applyReview(a, 'reject', 'Lina', { reason: 'x' }), /already approved/);
  const original = b.body;
  applyReview(b, 'edit', 'Lina', { text: 'New text' });
  assert.equal(b.review?.original_body, original);
  applyReview(c, 'reject', 'Lina', { reason: 'Already fixed yesterday' });
  assert.equal(c.status, 'rejected');
});

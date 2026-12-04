// Step 4: the morning summary a person reads (Markdown). Built from code-computed facts.
import type { NightData } from './data.ts';
import type { MeterCase } from './analyze.ts';
import type { Group } from './group.ts';
import type { WorkOrder } from './workorders.ts';

const EFFECT: Record<string, string> = {
  lost_revenue: 'bill too low', overbill_risk: 'bill too high (dispute risk)', bill_held: 'bill must be estimated/held',
  plausible: 'bill looks right', catch_up: 'catch-up, bill right', no_bill_effect: 'no bill effect',
};
const aed = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function totals(d: NightData, cases: MeterCase[], groups: Group[]) {
  const by = (e: string) => Math.round(groups.filter((g) => g.effect === e).reduce((s, g) => s + g.aedTotal, 0) * 100) / 100;
  return {
    night: d.night,
    flags: d.flags.length,
    meters: cases.length,
    groups: groups.length,
    shared_cause_groups: groups.filter((g) => g.kind === 'shared_cause').length,
    aed_per_night: Math.round(groups.reduce((s, g) => s + g.aedPerNight, 0) * 100) / 100,
    aed_total_so_far: Math.round(groups.reduce((s, g) => s + g.aedTotal, 0) * 100) / 100,
    aed_lost_revenue_so_far: by('lost_revenue'),
    aed_overbill_risk_so_far: by('overbill_risk'),
    aed_held_so_far: by('bill_held'),
    top_groups: groups.slice(0, 3).map((g) => ({ id: g.id, title: g.title, aed_total_so_far: g.aedTotal, owner: g.owner })),
  };
}

export function renderSummary(d: NightData, cases: MeterCase[], groups: Group[], orders: WorkOrder[], headline: string | null): string {
  const t = totals(d, cases, groups);
  const L: string[] = [];
  L.push(`# Morning triage: night of ${d.night}`, '');
  L.push(headline ? `> ${headline}` : `> ${t.flags} flags on ${t.meters} meters reduce to ${t.groups} problems (${t.shared_cause_groups} with a shared cause). About AED ${aed(t.aed_per_night)} per night is at risk, AED ${aed(t.aed_total_so_far)} so far. Biggest: ${t.top_groups[0]?.title ?? '-'}.`);
  L.push('', `_${headline ? 'Headline written by AI and fact-checked against the numbers below.' : 'Headline generated from the numbers below.'} All amounts are computed by code, not by AI._`, '');
  L.push(`| | AED so far |`, `|---|---:|`,
    `| Bill too low (lost revenue) | ${aed(t.aed_lost_revenue_so_far)} |`,
    `| Bill too high (credit / dispute risk) | ${aed(t.aed_overbill_risk_so_far)} |`,
    `| Bill must be estimated or held | ${aed(t.aed_held_so_far)} |`,
    `| **Total** | **${aed(t.aed_total_so_far)}** |`, '');

  L.push('## Ranked by money', '',
    '| # | Problem | Meters | Likely cause | Confidence | Bill effect | AED/night | AED so far | Owner | Urgency |',
    '|---|---|---:|---|---|---|---:|---:|---|---|');
  for (const g of groups) {
    L.push(`| ${g.id} | ${g.title}${g.kind === 'shared_cause' && !g.inDashboardCallout ? ' **(not in dashboard call-outs)**' : ''} | ${g.cases.length} | ${g.cause} | ${g.confidence} | ${EFFECT[g.effect]} | ${aed(g.aedPerNight)} | ${aed(g.aedTotal)} | ${g.owner} | ${g.urgency} |`);
  }

  const missed = groups.filter((g) => g.kind === 'shared_cause' && !g.inDashboardCallout);
  if (missed.length) {
    L.push('', '## Shared causes the dashboard does not call out', '',
      'The existing call-out only fires when more than 10% of one building breaks the same rule. These groups stay under that line:', '');
    for (const g of missed) L.push(`- **${g.id}** ${g.title}: ${g.evidence[0]}`);
  }

  L.push('', '## Evidence and money per group', '');
  for (const g of groups) {
    L.push(`### ${g.id}. ${g.title}`, '');
    for (const e of g.evidence) L.push(`- ${e}`);
    L.push(`- **Likely cause (${g.confidence} confidence):** ${g.cause}`);
    L.push(`- **Money:** ${EFFECT[g.effect]}; AED ${aed(g.aedPerNight)} per night, AED ${aed(g.aedTotal)} so far.`);
    if (g.cases.length <= 3) for (const c of g.cases) L.push(`  - ${c.meter.meter_id}: ${c.money.method}`);
    else L.push(`  - Per meter: ${g.cases.map((c) => `${c.meter.meter_id} ${aed(c.money.aedTotal)}`).join('; ')}. Method (first meter): ${g.cases[0].money.method}`);
    L.push('');
  }

  L.push('## Work orders (drafts, waiting for review)', '');
  for (const o of orders) L.push(`- **${o.id}** [${o.owner}, ${o.urgency}] ${o.title} (${o.status}${o.body_source === 'ai' ? ', AI wording, fact-checked' : ', template wording'})`);
  L.push('', 'Review with `npm run review`. Nothing is sent until a person approves it.', '');

  L.push('## Assumptions', '',
    `- Tariff: AED ${d.tariff.cooling_tariff_per_kwh} per kWh (example tariff file).`,
    `- Expected energy = water passed x ${d.tariff.typical_kwh_per_m3} kWh/m3 (typical temperature difference of 2 C), measured from the last reading before the fault began. Where the water register is unusable, the unit's typical night is used instead.`,
    '- "So far" = AED per night x nights in a row from the flag file. For faults older than the 14-night window, the per-night figure from the window is assumed for the earlier nights.',
    '- "Bill must be estimated/held" amounts are revenue delayed, not lost, if a fair estimate is billed.',
    '- Rules T3 and F2 do not change the bill; they cost the plant energy, which this data cannot price.',
    '- Confidence is "high" when the water-based estimate and the typical night agree within 35%.');
  return L.join('\n') + '\n';
}

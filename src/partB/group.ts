// Step 2 (plain code): group meter cases that probably share one root cause.
// Every group carries the evidence that made it a group, so a person can check it.
import { RULES, type MeterCase, type Owner, type BillEffect } from './analyze.ts';
import type { NightData } from './data.ts';

export type Group = {
  id: string;
  title: string;
  kind: 'shared_cause' | 'single_meter';
  buildings: string[];
  cases: MeterCase[];
  rules: string[];
  evidence: string[];
  cause: string;
  confidence: 'high' | 'medium' | 'low';
  owner: Owner;
  effect: BillEffect;
  aedPerNight: number;
  aedTotal: number;
  urgency: 'today' | 'this week' | 'when convenient';
  inDashboardCallout: boolean;
};

const day = (s: string) => Date.parse(s + 'T00:00:00Z') / 86400_000;
const uniq = <T>(a: T[]) => [...new Set(a)];
const sum = (a: number[]) => Math.round(a.reduce((x, y) => x + y, 0) * 100) / 100;
const floorsText = (cs: MeterCase[]) => {
  const f = uniq(cs.map((c) => c.meter.floor)).sort((a, b) => a - b);
  return f.length === 1 ? `floor ${f[0]}` : `floors ${f.join(', ')}`;
};
const meterList = (cs: MeterCase[]) => cs.map((c) => c.meter.meter_id).join(', ');

type Draft = Omit<Group, 'id' | 'effect' | 'aedPerNight' | 'aedTotal' | 'urgency' | 'inDashboardCallout' | 'buildings' | 'rules'>;

export function groupCases(d: NightData, cases: MeterCase[]): Group[] {
  const drafts: Draft[] = [];
  let pool = [...cases];
  const take = (picked: MeterCase[]) => { pool = pool.filter((c) => !picked.includes(c)); return picked; };

  // --- within a building, same main rule ---
  const buckets = new Map<string, MeterCase[]>();
  for (const c of pool) {
    const k = `${c.meter.building_id}|${c.primary}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(c);
  }
  for (const [key, bucket] of buckets) {
    const [bid, rule] = key.split('|');
    const b = d.buildings.get(bid);
    let rest = [...bucket];

    // a) spread over much of the building, starting at about the same time
    const floors = uniq(rest.map((c) => c.meter.floor));
    const onsetSpan = rest.length ? Math.max(...rest.map((c) => day(c.firstFlagged))) - Math.min(...rest.map((c) => day(c.firstFlagged))) : 99;
    if (rest.length >= 5 && b && floors.length >= Math.max(3, 0.4 * b.floors) && onsetSpan <= 3) {
      drafts.push(buildingWide(rule, bid, take(rest), b.floors, b.meters_checked));
      rest = [];
    }
    // b) meters that have been flagged since the day they were installed (commissioning)
    const sinceInstall = rest.filter((c) => c.meter.installed && day(c.firstFlagged) - day(c.meter.installed) <= 2);
    if (sinceInstall.length >= 2) {
      drafts.push({
        title: `${bid}: ${sinceInstall.length} new meters flagged ${rule} since the day they were installed`,
        kind: 'shared_cause', cases: take(sinceInstall),
        evidence: [
          `All ${sinceInstall.length} were installed between ${minMax(sinceInstall.map((c) => c.meter.installed))} and flagged within 2 days of installation.`,
          `Meters: ${meterList(sinceInstall)} (${floorsText(sinceInstall)}).`,
        ],
        cause: `Installation or commissioning fault on recently fitted meters (${RULES[rule].cause}). The same installer or the same set-up step is the common factor.`,
        confidence: 'high', owner: 'site team',
      });
      rest = rest.filter((c) => !sinceInstall.includes(c));
    }
    // c) installed in the same batch (within 7 days)
    const batch = largestWindow(rest, (c) => (c.meter.installed ? day(c.meter.installed) : NaN), 7);
    if (batch.length >= 3) {
      drafts.push({
        title: `${bid}: ${batch.length} meters from one installation batch, all ${rule}`,
        kind: 'shared_cause', cases: take(batch),
        evidence: [
          `All ${batch.length} meters were installed between ${minMax(batch.map((c) => c.meter.installed))} (one batch) on ${floorsText(batch)}.`,
          `They all break the same rule(s): ${uniq(batch.flatMap((c) => c.rules)).join(', ')}. Meters: ${meterList(batch)}.`,
        ],
        cause: batchCause(rule, batch),
        confidence: 'high', owner: 'site team',
      });
      rest = rest.filter((c) => !batch.includes(c));
    }
    // d) behind the same communications gateway
    const gw = largestBy(rest, (c) => c.meter.gateway_id);
    if (gw.length >= 3) {
      drafts.push({
        title: `${bid}: ${gw.length} meters on gateway ${gw[0].meter.gateway_id}, all ${rule}`,
        kind: 'shared_cause', cases: take(gw),
        evidence: [
          `All ${gw.length} meters report through gateway ${gw[0].meter.gateway_id} (${floorsText(gw)}).`,
          `Problem started ${minMax(gw.map((c) => c.firstFlagged))}. Meters: ${meterList(gw)}.`,
        ],
        cause: rule === 'U2'
          ? `Gateway ${gw[0].meter.gateway_id} (or the software reading it) is resending stored values instead of fresh readings. One fault, not ${gw.length} broken meters.`
          : `${capital(RULES[rule].cause)}, on ${gw.length} meters in the same area (${floorsText(gw)}, gateway ${gw[0].meter.gateway_id}). A shared local cause (for example a common valve actuator supply or control signal) is possible, but we cannot tell from this data; check one first.`,
        confidence: rule === 'U2' ? 'high' : 'low', owner: rule === 'U2' ? 'developer' : 'site team',
      });
    }
  }

  // --- across buildings: an identical fingerprint points to software or configuration ---
  // R1: the same drop in kWh on several meters
  const drops = pool.filter((c) => c.primary === 'R1');
  for (const same of clusters(drops, (c) => r1(dropOf(c)), 0.5)) {
    if (same.length < 2) continue;
    drafts.push({
      title: `${same.length} meters' running totals dropped by exactly ${r1(dropOf(same[0]))} kWh tonight`,
      kind: 'shared_cause', cases: take(same),
      evidence: [`Identical drop of ${r1(dropOf(same[0]))} kWh on ${meterList(same)}, on different gateways (${uniq(same.map((c) => c.meter.gateway_id)).join(', ')}).`,
        'Real meter swaps would not give the same number twice.'],
      cause: 'A software or decoding error in the reading pipeline (for example the wrong register being read), not physical meter replacements.',
      confidence: 'medium', owner: 'developer',
    });
  }
  // E3/E4: the same kWh-per-m3 ratio on several meters
  for (const rule of ['E3', 'E4']) {
    const list = pool.filter((c) => c.primary === rule && c.money.billedKwhPerNight !== null && c.money.expectedKwhFromWater);
    for (const same of clusters(list, ratioOf, 0.15, true)) {
      if (same.length < 3) continue;
      const avg = Math.round((same.reduce((s, c) => s + ratioOf(c), 0) / same.length) * 100) / 100;
      drafts.push({
        title: `${same.length} meters in ${uniq(same.map((c) => c.meter.building_id)).length} buildings record the same ${rule === 'E3' ? 'too-low' : 'too-high'} energy (${avg} of normal)`,
        kind: 'shared_cause', cases: take(same),
        evidence: [`Each records about ${avg} x the energy expected for its water flow: ${meterList(same)}.`,
          `Different buildings, gateways and install dates (${minMax(same.map((c) => c.meter.installed))}). Separate sensor faults would not all give the same ratio.`],
        cause: 'Probably one shared meter setting (for example a wrong scaling or unit parameter), not sensor placement at each flat. We cannot tell this from the data alone: check one meter on site first.',
        confidence: 'low', owner: 'developer',
      });
    }
  }
  // U1: big nights that are catch-ups after the same missed nights
  const catchUps = pool.filter((c) => c.money.effect === 'catch_up');
  for (const same of clusters(catchUps, (c) => c.money.missedNights.length ? day(c.money.missedNights[0]) * 100 + c.money.missedNights.length : NaN, 0)) {
    if (same.length < 2) continue;
    drafts.push({
      title: `${same.length} "high use" flags are catch-ups after the same missed reads (${same[0].money.missedNights.join(', ')})`,
      kind: 'shared_cause', cases: take(same),
      evidence: [`${meterList(same)} were not read on ${same[0].money.missedNights.join(', ')}; tonight's figure covers those nights and averages out normal.`],
      cause: 'No billing problem. The open question is why these meters were not read on the same nights (a reading job or network outage).',
      confidence: 'high', owner: 'developer',
    });
  }

  // --- everything left is a single meter ---
  for (const c of pool) {
    drafts.push({
      title: `${c.meter.unit} (${c.meter.meter_id}): ${c.rules.join(' + ')}`,
      kind: 'single_meter', cases: [c],
      evidence: c.flags.map((f) => f.message),
      cause: singleCause(c),
      confidence: c.rules.includes('T1') && c.flags.some((f) => f.return_c === 120 || f.supply_c === 120) ? 'high'
        : c.rules.length > 1 && (c.rules.includes('R2') || c.rules.includes('R3')) ? 'high' : 'medium',
      owner: RULES[c.primary]?.owner[0] ?? 'site team',
    });
  }

  const calloutKeys = new Set(d.callouts.map((x) => `${x.building_id}|${x.rule}`));
  const groups: Group[] = drafts.map((g) => {
    const effects = g.cases.map((c) => c.money.effect);
    const effect = (['lost_revenue', 'overbill_risk', 'bill_held', 'catch_up', 'plausible', 'no_bill_effect'] as BillEffect[])
      .find((e) => effects.includes(e))!;
    const aedPerNight = sum(g.cases.map((c) => c.money.aedPerNight));
    const aedTotal = sum(g.cases.map((c) => c.money.aedTotal));
    const buildings = uniq(g.cases.map((c) => c.meter.building_id));
    const rules = uniq(g.cases.flatMap((c) => c.rules));
    const high = g.cases.some((c) => c.severity === 'High');
    return {
      ...g, id: '', buildings, rules, effect, aedPerNight, aedTotal,
      urgency: g.owner === 'plant operator' || aedPerNight >= 50 || (high && aedPerNight > 0) ? 'today'
        : aedPerNight > 0 || high ? 'this week' : 'when convenient',
      inDashboardCallout: buildings.length === 1 && rules.some((r) => calloutKeys.has(`${buildings[0]}|${r}`)),
    };
  });

  // Rank by money (total so far), then by severity of the effect.
  const effectRank: Record<BillEffect, number> = { lost_revenue: 0, overbill_risk: 0, bill_held: 1, plausible: 3, catch_up: 4, no_bill_effect: 2 };
  groups.sort((a, b) => b.aedTotal - a.aedTotal || effectRank[a.effect] - effectRank[b.effect] || b.cases.length - a.cases.length);
  groups.forEach((g, i) => (g.id = `G${String(i + 1).padStart(2, '0')}`));
  return groups;
}

function buildingWide(rule: string, bid: string, cs: MeterCase[], floors: number, checked: number): Draft {
  const plant = rule === 'T3';
  return {
    title: `${bid}: ${cs.length} meters across ${uniq(cs.map((c) => c.meter.floor)).length} of ${floors} floors flagged ${rule}`,
    kind: 'shared_cause', cases: cs,
    evidence: [
      `${cs.length} of ${checked} meters (${Math.round((cs.length / checked) * 100)}%) on ${floorsText(cs)}, on ${uniq(cs.map((c) => c.meter.gateway_id)).length} different gateways.`,
      `All started between ${minMax(cs.map((c) => c.firstFlagged))}.`,
      ...(plant ? [`Supply water at these meters tonight: ${minMax(cs.flatMap((c) => c.flags.filter((f) => f.rule === 'T3').map((f) => f.supply_c)).map(String))} C (normal is about 6-10 C).`] : []),
    ],
    cause: plant
      ? 'The chilled water reaching the building is too warm: a central plant or building supply problem (chiller, pumps, valves or heat exchanger), not separate meter faults.'
      : `One shared cause across the building is likely (${RULES[rule].cause}).`,
    confidence: plant ? 'high' : 'medium',
    owner: plant ? 'plant operator' : RULES[rule].owner[0],
  };
}

function batchCause(rule: string, batch: MeterCase[]): string {
  if (rule === 'T2') {
    const e5 = batch.filter((c) => c.rules.includes('E5')).length;
    return `Supply and return temperature sensors were most likely swapped (or the meters left in heating mode) when this batch was installed.` +
      (e5 ? ` ${e5} of them also show a fixed power value that does not match the flow, which fits a set-up mistake.` : '') +
      ` The "no temperature difference" (F2) flags on these meters are a side effect of the swap, not stuck valves.`;
  }
  return `Installation fault common to this batch (${RULES[rule].cause}).`;
}

function singleCause(c: MeterCase): string {
  const r = c.rules;
  if (r.includes('R2') && r.includes('R1')) return 'Meter replaced or its memory reset: kWh and m3 both went to zero. Record the old and new readings.';
  if (r.includes('R3')) return 'Software or decoding error: a negative running total is impossible for a real meter.';
  if (r.includes('T1') && c.flags.some((f) => f.return_c === 120 || f.supply_c === 120)) return 'A temperature sensor is unplugged or broken (it reads exactly 120 C).';
  if (r.includes('T2') && r.includes('F2')) return 'Supply and return sensors probably swapped on this meter (return reads colder than supply).';
  if (r[0] === 'T3') return 'Only this meter sees warm supply water, so most likely its supply sensor (one meter, not the plant).';
  if (r[0] === 'U1') return c.money.effect === 'catch_up' ? 'Catch-up after missed reads; no billing problem.' : 'Real heavy use is most likely (the water passed explains the energy), but a meter error cannot be ruled out from one night.';
  return RULES[r[0]]?.cause ? `${capital(RULES[r[0]].cause)}.` : 'We cannot tell from this data.';
}

const capital = (s: string) => s[0].toUpperCase() + s.slice(1);
const r1 = (n: number) => Math.round(n * 10) / 10;
const minMax = (xs: string[]) => {
  const s = [...xs].sort();
  return s[0] === s.at(-1) ? s[0] : `${s[0]} and ${s.at(-1)}`;
};
const dropOf = (c: MeterCase) => {
  const f = c.flags.find((x) => x.rule === 'R1');
  const m = f?.message.match(/from ([\d,.-]+) to ([\d,.-]+)/);
  return m ? Number(m[1].replace(/,/g, '')) - Number(m[2].replace(/,/g, '')) : NaN;
};
const ratioOf = (c: MeterCase) => (c.money.billedKwhPerNight ?? 0) / (c.money.expectedKwhFromWater || 1);

function largestBy(cs: MeterCase[], key: (c: MeterCase) => string): MeterCase[] {
  const m = new Map<string, MeterCase[]>();
  for (const c of cs) m.set(key(c), [...(m.get(key(c)) ?? []), c]);
  return [...m.values()].sort((a, b) => b.length - a.length)[0] ?? [];
}

function largestWindow(cs: MeterCase[], v: (c: MeterCase) => number, width: number): MeterCase[] {
  const s = cs.filter((c) => !Number.isNaN(v(c))).sort((a, b) => v(a) - v(b));
  let best: MeterCase[] = [];
  for (let i = 0; i < s.length; i++) {
    const w = s.filter((c) => v(c) >= v(s[i]) && v(c) - v(s[i]) <= width);
    if (w.length > best.length) best = w;
  }
  return best;
}

/** Simple 1-D clustering: sorted values, a new cluster when the gap exceeds tol (relative if rel=true). */
function clusters(cs: MeterCase[], v: (c: MeterCase) => number, tol: number, rel = false): MeterCase[][] {
  const s = cs.filter((c) => Number.isFinite(v(c))).sort((a, b) => v(a) - v(b));
  const out: MeterCase[][] = [];
  for (const c of s) {
    const last = out.at(-1);
    const prev = last?.at(-1);
    const close = prev !== undefined && (rel ? Math.abs(v(c) - v(prev)) <= tol * Math.abs(v(prev) || 1) : Math.abs(v(c) - v(prev)) <= tol);
    if (last && close) last.push(c);
    else out.push([c]);
  }
  return out;
}

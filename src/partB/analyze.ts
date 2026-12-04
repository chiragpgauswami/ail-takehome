// Step 1 (plain code): one "case" per meter, and the money estimate for it. No AI touches the numbers.
import type { Flag, Meter, NightData, Reading } from './data.ts';

export type Owner = 'site team' | 'developer' | 'plant operator';

// From the primer (Appendix 1). Order = priority when a meter breaks several rules.
export const RULES: Record<string, { plain: string; cause: string; owner: Owner[]; billEffect: boolean }> = {
  R3: { plain: 'running total is negative', cause: 'software or decoding error', owner: ['developer'], billEffect: true },
  R2: { plain: 'running total reset to zero', cause: 'meter replaced or memory reset', owner: ['site team'], billEffect: true },
  R1: { plain: 'running total went down', cause: 'meter replaced, or wrong register read', owner: ['site team', 'developer'], billEffect: true },
  U2: { plain: 'all six values identical to previous reads (not read fresh)', cause: 'software resending stored values, or a meter that stopped updating', owner: ['developer', 'site team'], billEffect: true },
  E1: { plain: '0 kWh although water has passed (never counted energy)', cause: 'temperature sensors missing, swapped or broken; calculator fault', owner: ['site team'], billEffect: true },
  E2: { plain: 'kWh stopped counting for 3 nights while water flowed', cause: 'sensor or calculator fault that started recently', owner: ['site team'], billEffect: true },
  T2: { plain: 'return colder than supply while water flows', cause: 'supply and return sensors swapped, or meter in heating mode', owner: ['site team'], billEffect: true },
  T1: { plain: 'temperature outside 4-40 C (120 C = unplugged sensor)', cause: 'failed or disconnected sensor', owner: ['site team'], billEffect: true },
  F1: { plain: 'water flowing backwards', cause: 'flow sensor fitted the wrong way round', owner: ['site team'], billEffect: true },
  E4: { plain: 'very high kWh for the water used', cause: 'return sensor reads too warm, or wrong meter setting', owner: ['site team'], billEffect: true },
  E3: { plain: 'very low kWh for the water used', cause: 'sensors in the wrong place, or bypass', owner: ['site team'], billEffect: true },
  E5: { plain: "meter's own power does not match flow x temperature difference", cause: 'wrong meter configuration', owner: ['site team', 'developer'], billEffect: true },
  U1: { plain: "tonight's use is 4x or more the unit's usual night", cause: 'real heavy use, a catch-up after missed nights, or a meter error', owner: ['developer'], billEffect: true },
  T3: { plain: 'supply water too warm (above 15 C) while water flows', cause: 'one meter: sensor; most of a building: plant problem', owner: ['site team'], billEffect: false },
  F2: { plain: 'water flowing with no temperature difference for 3 nights', cause: 'valve stuck open or actuator failed', owner: ['site team'], billEffect: false },
};
const PRIORITY = Object.keys(RULES);

export type BillEffect =
  | 'lost_revenue'     // meter under-counts: we bill too little
  | 'overbill_risk'    // meter over-counts: resident may dispute, we may owe a credit
  | 'bill_held'        // the total cannot be used tonight: bill must be estimated or held
  | 'plausible'        // flag is real but the energy total still looks right: no money at risk
  | 'catch_up'         // a big night that only makes up for missed reads: bill correct
  | 'no_bill_effect';  // rule does not affect the bill (T3, F2)

export type Money = {
  effect: BillEffect;
  kwhPerNight: number;      // size of the problem in kWh per night (always >= 0)
  aedPerNight: number;
  aedTotal: number;         // per night x nights in a row
  nights: number;           // nights in a row (from the flag file)
  confidence: 'high' | 'medium' | 'low';
  method: string;           // how it was worked out, in plain words
  // the raw numbers behind it, kept for the reviewer and for the fact check of AI text
  billedKwhPerNight: number | null;
  expectedKwhFromWater: number | null;
  typicalKwhPerNight: number;
  missedNights: string[];
};

export type MeterCase = {
  meter: Meter;
  flags: Flag[];
  rules: string[];          // by priority
  primary: string;
  severity: 'High' | 'Medium' | 'Low';
  nightsInARow: number;
  firstFlagged: string;
  money: Money;
};

const day = (s: string) => Date.parse(s + 'T00:00:00Z') / 86400_000;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

export function buildCases(d: NightData): MeterCase[] {
  const byMeter = new Map<string, Flag[]>();
  for (const f of d.flags) {
    if (!byMeter.has(f.meter_id)) byMeter.set(f.meter_id, []);
    byMeter.get(f.meter_id)!.push(f);
  }
  const cases: MeterCase[] = [];
  for (const [id, flags] of byMeter) {
    const meter = d.meters.get(id) ?? {
      meter_id: id, building_id: flags[0].building_id, unit: flags[0].unit, floor: flags[0].floor,
      unit_type: 'unknown', gateway_id: 'unknown', installed: '', typical_kwh_per_night: NaN,
    };
    const rules = [...new Set(flags.map((f) => f.rule))].sort((a, b) => rank(a) - rank(b));
    const sev = flags.some((f) => f.severity === 'High') ? 'High' : flags.some((f) => f.severity === 'Medium') ? 'Medium' : 'Low';
    const nightsInARow = Math.max(...flags.map((f) => f.nights_in_a_row));
    const firstFlagged = flags.map((f) => f.first_flagged_night).sort()[0];
    const c: MeterCase = { meter, flags, rules, primary: rules[0], severity: sev, nightsInARow, firstFlagged, money: null as unknown as Money };
    c.money = moneyFor(c, d.readings.get(id) ?? [], d);
    cases.push(c);
  }
  return cases;
}

const rank = (rule: string) => (PRIORITY.indexOf(rule) === -1 ? 99 : PRIORITY.indexOf(rule));

export function moneyFor(c: MeterCase, rs: Reading[], d: NightData): Money {
  const tariff = d.tariff.cooling_tariff_per_kwh;
  const kwhPerM3 = d.tariff.typical_kwh_per_m3;
  const typical = c.meter.typical_kwh_per_night;
  const nights = c.nightsInARow;
  const tonight = rs.find((r) => r.night === d.night) ?? rs.at(-1);

  const out = (effect: BillEffect, kwhPerNight: number, confidence: Money['confidence'], method: string, extra: Partial<Money> = {}): Money => ({
    effect, kwhPerNight: r1(Math.max(0, kwhPerNight)), aedPerNight: r2(Math.max(0, kwhPerNight) * tariff),
    aedTotal: r2(Math.max(0, kwhPerNight) * tariff * nights), nights, confidence, method,
    billedKwhPerNight: null, expectedKwhFromWater: null, typicalKwhPerNight: typical, missedNights: [], ...extra,
  });

  if (c.rules.every((r) => !RULES[r]?.billEffect)) {
    return out('no_bill_effect', 0, 'high', 'Rule does not change the bill: the meter still measures the energy actually delivered (efficiency or comfort issue only).');
  }
  if (!tonight) return out('bill_held', typical, 'low', 'No readings available; used the typical night.');

  // Reference point: the last reading before the problem started (inside the 14-night window).
  const before = [...rs].reverse().find((r) => r.night < c.firstFlagged);
  const base = before ?? rs.find((r) => r.night < tonight.night);
  const missedNights = missingNights(rs, base?.night ?? tonight.night, tonight.night);
  if (!base) return out('bill_held', typical, 'low', 'Only one reading in the window; used the typical night.', { missedNights });

  const span = Math.max(1, day(tonight.night) - day(base.night));
  const billed = (tonight.cooling_kwh - base.cooling_kwh) / span;
  const water = (tonight.volume_m3 - base.volume_m3) / span;
  const fromWater = water > 0 ? water * kwhPerM3 : null;
  const nums = { billedKwhPerNight: r1(billed), expectedKwhFromWater: fromWater === null ? null : r1(fromWater), missedNights };
  const agree = fromWater !== null && Math.abs(fromWater - typical) / typical <= 0.35;
  const conf: Money['confidence'] = agree ? 'high' : 'medium';
  const expected = fromWater ?? typical;
  const expectedSource = fromWater !== null ? `water passed (${r1(water)} m3/night x ${kwhPerM3} kWh/m3)` : 'the unit\'s typical night';

  if (c.rules.some((r) => r === 'R1' || r === 'R2' || r === 'R3')) {
    return out('bill_held', expected, 'medium',
      `The running total cannot be used (tonight's difference would be ${r1(tonight.cooling_kwh - (rs[rs.indexOf(tonight) - 1]?.cooling_kwh ?? tonight.cooling_kwh))} kWh). Bill must be estimated: about ${r1(expected)} kWh/night from ${expectedSource}.`, nums);
  }
  if (c.rules.includes('U2')) {
    return out('bill_held', typical, 'medium',
      `Values are frozen, so nothing is billed while this lasts. Estimated from the unit's typical night (${typical} kWh). If the meter itself kept counting, a fresh read will catch up; we cannot tell that from this data.`, nums);
  }
  if (c.primary === 'U1' && c.rules.length === 1) {
    if (missedNights.length > 0) {
      return out('catch_up', 0, 'high',
        `Readings were missing on ${missedNights.join(', ')}, so tonight covers ${span} nights: ${r1(billed)} kWh/night against a typical ${typical}. A catch-up, not real over-use.`, nums);
    }
    if (fromWater !== null && Math.abs(billed - fromWater) / fromWater <= 0.35) {
      return out('plausible', 0, 'medium',
        `No missed nights. The water passed (${r1(water)} m3) explains the energy (${r1(fromWater)} kWh expected vs ${r1(billed)} billed), so it looks like real heavy use. Keep an eye on it in case of a dispute.`, nums);
    }
    return out('overbill_risk', billed - Math.max(expected, typical), 'medium',
      `No missed nights and the water passed does not explain it: ${r1(billed)} kWh billed vs about ${r1(expected)} expected.`, nums);
  }

  const gap = expected - billed;
  if (Math.abs(gap) <= 0.25 * expected) {
    return out('plausible', 0, conf,
      `The energy total still moves in line with ${expectedSource}: ${r1(billed)} kWh/night billed vs about ${r1(expected)} expected. The flag needs fixing but the bill looks right.`, nums);
  }
  if (gap > 0) {
    return out('lost_revenue', gap, conf,
      `Billed ${r1(billed)} kWh/night vs about ${r1(expected)} expected from ${expectedSource}: about ${r1(gap)} kWh/night not billed.`, nums);
  }
  return out('overbill_risk', -gap, conf,
    `Billed ${r1(billed)} kWh/night vs about ${r1(expected)} expected from ${expectedSource}: about ${r1(-gap)} kWh/night too much.`, nums);
}

function missingNights(rs: Reading[], from: string, to: string): string[] {
  const have = new Set(rs.map((r) => r.night));
  const out: string[] = [];
  for (let t = day(from) + 1; t < day(to); t++) {
    const n = new Date(t * 86400_000).toISOString().slice(0, 10);
    if (!have.has(n)) out.push(n);
  }
  return out;
}

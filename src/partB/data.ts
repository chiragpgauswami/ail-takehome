// Loads one night's files. Column names follow sample_data/partB; any night with the same columns works.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Flag = {
  flag_id: string; night: string; building_id: string; building_name: string; unit: string; floor: number;
  meter_id: string; rule: string; severity: 'High' | 'Medium' | 'Low'; message: string;
  nights_in_a_row: number; first_flagged_night: string;
  supply_c: number; return_c: number; flow_m3h: number; power_kw: number; cooling_kwh: number; volume_m3: number;
};
export type Meter = {
  meter_id: string; building_id: string; unit: string; floor: number; unit_type: string;
  gateway_id: string; installed: string; typical_kwh_per_night: number;
};
export type Reading = {
  meter_id: string; night: string; cooling_kwh: number; volume_m3: number;
  flow_m3h: number; power_kw: number; supply_c: number; return_c: number;
};
export type Building = { building_id: string; building_name: string; floors: number; meters_checked: number };
export type Callout = { building_id: string; rule: string; meters_flagged: number; line: string };
export type Tariff = { currency: string; cooling_tariff_per_kwh: number; typical_kwh_per_m3: number };

export type NightData = {
  night: string;
  flags: Flag[];
  meters: Map<string, Meter>;
  readings: Map<string, Reading[]>; // per meter, sorted by night
  buildings: Map<string, Building>;
  callouts: Callout[];
  tariff: Tariff;
};

/** Minimal RFC 4180 CSV parser (quoted fields, commas and quotes inside quotes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows;
  return body.filter((r) => r.length > 1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

const NUM = new Set(['floor', 'nights_in_a_row', 'supply_c', 'return_c', 'flow_m3h', 'power_kw', 'cooling_kwh',
  'volume_m3', 'typical_kwh_per_night', 'floors', 'meters_checked', 'meters_flagged']);
const typed = <T>(r: Record<string, string>): T =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, NUM.has(k) ? Number(v) : v])) as T;
const csv = <T>(dir: string, f: string) => parseCsv(readFileSync(join(dir, f), 'utf8')).map((r) => typed<T>(r));

export function loadNight(dir: string): NightData {
  const flags = csv<Flag>(dir, 'reading_flag.csv');
  if (flags.length === 0) throw new Error('reading_flag.csv has no rows');
  const readings = new Map<string, Reading[]>();
  for (const r of csv<Reading>(dir, 'readings_last14.csv')) {
    if (!readings.has(r.meter_id)) readings.set(r.meter_id, []);
    readings.get(r.meter_id)!.push(r);
  }
  for (const list of readings.values()) list.sort((a, b) => a.night.localeCompare(b.night));
  return {
    night: flags[0].night,
    flags,
    meters: new Map(csv<Meter>(dir, 'meters.csv').map((m) => [m.meter_id, m])),
    readings,
    buildings: new Map(csv<Building>(dir, 'buildings.csv').map((b) => [b.building_id, b])),
    callouts: csv<Callout>(dir, 'building_callouts.csv'),
    tariff: JSON.parse(readFileSync(join(dir, 'tariff_EXAMPLE.json'), 'utf8')),
  };
}

// Loads the reference files and does the plain-code lookups (no AI here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAMPLE_A } from '../shared/paths.ts';

export type Contact = { name: string; phone: string; role: string; authorised: boolean };
export type Site = { site_id: string; name: string; area: string; access_notes?: string };
export type Customer = {
  customer_id: string; name: string; language_preference: string;
  contacts: Contact[]; sites: Site[]; contract_id: string | null;
};
export type Machine = {
  serial: string; model: string; type: string; site_id: string; location_in_site: string;
  capacity: string; installed: string; warranty_end: string; contract_id: string | null;
  last_service: string; business_critical: boolean; notes: string;
};
export type OpenTicket = {
  ticket_id: string; customer_id: string; site_id: string; machine_serial: string;
  summary_en: string; status: string; created_at: string; visit_confirmed_by_dispatcher: string | null;
};
export type Contract = { label: string; response_target_hours: number; emergency_line: boolean };

export type RefData = {
  customers: Customer[];
  machines: Machine[];
  contracts: Record<string, Contract>;
  openTickets: OpenTicket[];
  ticketSchema: object;
  policy: string;
  dir: string;
};

const readJson = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8'));

export function loadRefData(dir = SAMPLE_A): RefData {
  const machinesFile = readJson(dir, 'machines.json');
  return {
    customers: readJson(dir, 'customers.json').customers,
    machines: machinesFile.machines,
    contracts: machinesFile.contracts,
    openTickets: readJson(dir, 'open_tickets.json').tickets,
    ticketSchema: readJson(dir, 'ticket_schema.json'),
    policy: readFileSync(join(dir, 'service_policy.md'), 'utf8'),
    dir,
  };
}

export const normalizePhone = (p: string) => '+' + p.replace(/\D/g, '');
export const normalizeSerial = (s: string) => s.toUpperCase().replace(/[^A-Z0-9-]/g, '');

/** Verification rule: the WhatsApp number must match an AUTHORISED contact. */
export function lookupCaller(data: RefData, phone: string): { customer: Customer; contact: Contact } | null {
  const p = normalizePhone(phone);
  for (const customer of data.customers) {
    const contact = customer.contacts.find((c) => c.authorised && normalizePhone(c.phone) === p);
    if (contact) return { customer, contact };
  }
  return null;
}

export function lookupMachine(data: RefData, serial: string): Machine | null {
  const s = normalizeSerial(serial);
  return data.machines.find((m) => normalizeSerial(m.serial) === s) ?? null;
}

export function machinesOf(data: RefData, customer: Customer): Machine[] {
  const sites = new Set(customer.sites.map((s) => s.site_id));
  return data.machines.filter((m) => sites.has(m.site_id));
}

export function openTicketFor(data: RefData, serial: string): OpenTicket | null {
  const s = normalizeSerial(serial);
  return data.openTickets.find((t) => normalizeSerial(t.machine_serial) === s) ?? null;
}

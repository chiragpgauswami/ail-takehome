// Dispatcher (human) actions from the terminal. The web page /dispatcher does the same.
//   npm run dispatcher -- list
//   npm run dispatcher -- show <ref>
//   npm run dispatcher -- approve <ref> --time "Mon 30 Nov, 14:00-16:00" --by "Dispatcher name" [--callback-done]
import { approveVisit, listQueue } from './store.ts';

const [cmd = 'list', ref, ...rest] = process.argv.slice(2);
const opt = (name: string) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] ?? '' : '';
};

if (cmd === 'list') {
  const q = listQueue();
  if (q.length === 0) console.log('Queue is empty. Run `npm run scenarios` or use the web chat first.');
  for (const e of q) {
    const t = e.ticket;
    console.log([
      e.ref.padEnd(10), t.urgency_suggested, t.status.padEnd(26), (t.customer_verified ? 'verified' : 'UNVERIFIED').padEnd(10),
      (t.machine_serial ?? '-').padEnd(12), e.dispatch ? `CONFIRMED ${e.dispatch.visit_time}` : 'awaiting dispatcher',
    ].join('  '));
    console.log(`            ${t.issue_summary_en}`);
  }
} else if (cmd === 'show') {
  const e = listQueue().find((x) => x.ref === ref);
  console.log(e ? JSON.stringify(e, null, 2) : `No ticket ${ref}`);
} else if (cmd === 'approve') {
  try {
    const m = approveVisit(ref ?? '', { visitTime: opt('--time'), dispatcher: opt('--by'), callbackDone: rest.includes('--callback-done') });
    console.log(`Confirmed. Sent to ${m.to}:\n  ${m.text}`);
  } catch (e) {
    console.error(`Not approved: ${(e as Error).message}`);
    process.exitCode = 1;
  }
} else {
  console.log('Commands: list | show <ref> | approve <ref> --time "..." --by "name" [--callback-done]');
}

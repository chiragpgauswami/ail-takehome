import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from './paths.ts';

export const runsDir = () => process.env.RUNS_DIR || join(ROOT, 'runs');

/** Append one JSON event per line. Every run of both parts is reviewable from these files. */
export function logEvent(file: string, type: string, data: unknown): void {
  const path = join(runsDir(), file);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ t: new Date().toISOString(), type, data }) + '\n');
}

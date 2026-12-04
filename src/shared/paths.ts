import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const SAMPLE_A = join(ROOT, 'sample_data', 'partA');
export const SAMPLE_B = join(ROOT, 'sample_data', 'partB');
export const stateDir = () => process.env.STATE_DIR || join(ROOT, 'state');

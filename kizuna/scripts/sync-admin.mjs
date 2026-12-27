// Copy the shared board core into the kizuna-admin Worker's tree.
// Usage: node scripts/sync-admin.mjs <path-to-kizuna-admin>
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: node scripts/sync-admin.mjs <path-to-kizuna-admin>');
  process.exit(1);
}
const dest = join(target, 'src', 'kizuna');
mkdirSync(dest, { recursive: true });
for (const file of ['board-core.js', 'defaults-css.js']) {
  cpSync(join('src', file), join(dest, file));
}
cpSync(join('src', 'vendor'), join(dest, 'vendor'), { recursive: true });
console.log(`synced board core to ${dest}`);

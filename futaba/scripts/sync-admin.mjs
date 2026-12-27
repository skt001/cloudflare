// Copy the shared board core into the futaba-admin Worker's tree.
// Usage: node scripts/sync-admin.mjs <path-to-futaba-admin>
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: node scripts/sync-admin.mjs <path-to-futaba-admin>');
  process.exit(1);
}
const dest = join(target, 'src', 'futaba');
mkdirSync(dest, { recursive: true });
cpSync(join('src', 'board-core.js'), join(dest, 'board-core.js'));
console.log(`synced board core to ${dest}`);

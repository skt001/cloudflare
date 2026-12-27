// Smoke test: seeds a board through the admin-side operations, boots
// wrangler dev locally, and walks the public flows. The public Worker
// must expose no management surface.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runAdminOp } from '../../futaba-admin/src/futaba/admin-ops.js';

const PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}`;
const persist = mkdtempSync(join(tmpdir(), 'futaba-test-'));

if (!existsSync('wrangler.toml')) {
  const example = readFileSync('wrangler.example.toml', 'utf8');
  writeFileSync('wrangler.toml',
    example.replace('<wrangler d1 list で確認した id>',
                    '00000000-0000-0000-0000-000000000000'));
}

class Statement {
  constructor(sqlite, sql) { this.statement = sqlite.prepare(sql); this.params = []; }
  bind(...params) { this.params = params; return this; }
  async first() { return this.statement.get(...this.params) ?? null; }
  async all() { return { results: this.statement.all(...this.params).map((r) => ({ ...r })) }; }
  async run() {
    const result = this.statement.run(...this.params);
    return { meta: { changes: Number(result.changes) } };
  }
}
class FakeD1 {
  constructor() { this.sqlite = new DatabaseSync(':memory:'); }
  prepare(sql) { return new Statement(this.sqlite, sql); }
  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const s of statements) results.push(await s.run());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (e) {
      this.sqlite.exec('ROLLBACK');
      throw e;
    }
  }
}
const fake = new FakeD1();
await runAdminOp({ DB: fake }, 'createBoard', { bbs: 'img', title: '画像掲示板' });
const hex = (bytes) => "X'" + Buffer.from(bytes).toString('hex') + "'";
const quote = (s) => "'" + String(s).replaceAll("'", "''") + "'";
let seedSql = 'CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1);\n' +
  'CREATE TABLE IF NOT EXISTS chunks (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, idx));\n';
for (const r of fake.sqlite.prepare('SELECT * FROM files').all()) {
  seedSql += `INSERT INTO files VALUES (${quote(r.path)}, ${r.size}, ${r.updated_at}, ${r.version});\n`;
}
for (const r of fake.sqlite.prepare('SELECT * FROM chunks').all()) {
  seedSql += `INSERT INTO chunks VALUES (${quote(r.path)}, ${r.idx}, ${hex(r.data)});\n`;
}
const seedFile = join(persist, 'seed.sql');
writeFileSync(seedFile, seedSql);
execFileSync('npx', ['wrangler', 'd1', 'execute', 'futaba', '--local',
  '--persist-to', persist, '--file', seedFile], { stdio: 'pipe' });

const proc = spawn(
  'npx',
  ['wrangler', 'dev', '--local', '--port', String(PORT), '--ip', '127.0.0.1',
   '--persist-to', persist],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
);
let log = '';
proc.stdout.on('data', (d) => (log += d));
proc.stderr.on('data', (d) => (log += d));

let passed = 0;
function check(name, cond, extra = '') {
  if (!cond) throw new Error(`FAIL: ${name} ${extra}`);
  passed++;
  console.log(`ok - ${name}`);
}

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

try {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/v1/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new Error('server did not start\n' + log);
  }

  let r = await fetch(`${BASE}/api/v1/boards`);
  const boards = await r.json();
  check('seeded board listed', boards.boards[0]?.bbs === 'img', JSON.stringify(boards));

  r = await fetch(`${BASE}/api/v1/boards/img/threads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sub: '最初のスレ', name: '名無し#tripkey', email: '',
      com: 'こんにちは\n>引用', pwd: 'delkey1',
      imageBase64: PNG_1X1, imageName: 'a.png',
    }),
  });
  const createdText = await r.text();
  if (r.status !== 201) throw new Error('create failed ' + r.status + ' ' + createdText + '\n' + log);
  const created = JSON.parse(createdText);
  check('api create thread with image', r.status === 201 && created.no === 2, JSON.stringify(created));

  r = await fetch(`${BASE}/img/futaba.htm`);
  const page = await r.text();
  check('static page has thread', page.includes('最初のスレ') && page.includes('src/'), page.slice(0, 200));
  check('trip applied', /◆[a-zA-Z0-9./]{10}/.test(page), page.slice(0, 400));
  check('quote colored', page.includes('color="#789922"'), page.slice(0, 400));

  r = await fetch(`${BASE}/api/v1/boards/img/threads/2`);
  const thread = await r.json();
  check('api read thread', thread.posts[0].ext === '.png', JSON.stringify(thread));

  const imgPath = thread.posts[0].image;
  r = await fetch(`${BASE}/img/${imgPath}`);
  check('image served', r.status === 200 && r.headers.get('Content-Type') === 'image/png');

  // Legacy multipart reply with sage.
  const form = new FormData();
  form.set('mode', 'regist');
  form.set('resto', '2');
  form.set('name', '');
  form.set('email', 'sage');
  form.set('sub', '');
  form.set('com', 'レスです');
  form.set('pwd', 'delkey2');
  r = await fetch(`${BASE}/img/futaba.php`, { method: 'POST', body: form });
  check('legacy reply', r.status === 200 && (await r.text()).includes('画面を切り替えます'));

  r = await fetch(`${BASE}/img/futaba.php?res=2`);
  const resPage = await r.text();
  check('res page', resPage.includes('レス送信モード') && resPage.includes('レスです'));

  r = await fetch(`${BASE}/api/v1/boards/img/search?q=${encodeURIComponent('レス')}`);
  const search = await r.json();
  check('api search', search.hits.length === 1 && search.hits[0].no === 3, JSON.stringify(search));

  const mcp = async (method, params) => {
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };
  let m = await mcp('initialize', { protocolVersion: '2025-03-26' });
  check('mcp initialize', m.result.serverInfo.name === 'futaba-worker');
  m = await mcp('tools/list');
  check('mcp tools/list', m.result.tools.some((t) => t.name === 'create_thread'));
  check('mcp has no admin tools', !m.result.tools.some((t) => t.name.startsWith('admin_')));
  m = await mcp('tools/call', {
    name: 'reply', arguments: { bbs: 'img', no: 2, com: 'MCPから返信', pwd: 'delkey3' },
  });
  check('mcp reply', m.result.structuredContent.no === 4, JSON.stringify(m));

  // Delete-key removal of the MCP reply.
  r = await fetch(`${BASE}/api/v1/boards/img/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ numbers: [4], pwd: 'delkey3' }),
  });
  const deleted = await r.json();
  check('delete-key removal', deleted.deleted?.[0] === 4, JSON.stringify(deleted));

  // No management surface on the public Worker.
  for (const [name, path, options] of [
    ['create board', '/api/v1/boards', { method: 'POST', body: '{}' }],
    ['put file', '/api/v1/files/img/img.log', { method: 'PUT', body: 'x' }],
    ['delete file', '/api/v1/files/img/img.log', { method: 'DELETE' }],
  ]) {
    r = await fetch(BASE + path, options);
    check(`no admin route: ${name}`, r.status === 404, String(r.status));
  }
  const adminForm = new FormData();
  adminForm.set('mode', 'admin');
  r = await fetch(`${BASE}/img/futaba.php`, { method: 'POST', body: adminForm });
  check('legacy admin mode rejected', r.status === 400, String(r.status));

  console.log(`\nPASS ${passed} checks`);
} finally {
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
}

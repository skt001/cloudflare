// Smoke test: seeds a board file set directly, boots wrangler dev
// locally, and walks the public flows. The public Worker must expose
// no management surface.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_BBS_HTML, DEFAULT_SETTING, DEFAULT_THREAD_HTML,
  ensureSchema, utf8Encoder, writeFileStatements,
} from '../src/board-core.js';
import { BBS_CSS, THREAD_CSS } from '../src/defaults-css.js';

const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const persist = mkdtempSync(join(tmpdir(), 'kizuna-test-'));

// Local runs need a wrangler.toml; derive one from the example if absent.
if (!existsSync('wrangler.toml')) {
  const example = readFileSync('wrangler.example.toml', 'utf8');
  writeFileSync('wrangler.toml',
    example.replace('<wrangler d1 list で確認した id>',
                    '00000000-0000-0000-0000-000000000000'));
}

// Seed: run the admin operation against an in-memory D1 stand-in, then
// dump its tables as SQL into the local D1 wrangler will serve.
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
await ensureSchema({ DB: fake });
{
  const setting = { ...DEFAULT_SETTING, title: 'テスト板' };
  const files = {
    'test1/setting.json': utf8Encoder.encode(JSON.stringify(setting, null, 2)),
    'test1/subject.txt': new Uint8Array(0),
    'test1/bbs.html': utf8Encoder.encode(DEFAULT_BBS_HTML),
    'test1/thread.html': utf8Encoder.encode(DEFAULT_THREAD_HTML),
    'test1/bbs.css': utf8Encoder.encode(BBS_CSS),
    'test1/thread.css': utf8Encoder.encode(THREAD_CSS),
  };
  const statements = Object.entries(files)
    .flatMap(([path, bytes]) => writeFileStatements({ DB: fake }, path, bytes, Date.now()));
  await fake.batch(statements);
}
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
execFileSync('npx', ['wrangler', 'd1', 'execute', 'kizuna', '--local',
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
const sjis = (buf) => new TextDecoder('shift_jis').decode(buf);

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
  check('seeded board listed', boards.boards[0]?.bbs === 'test1', JSON.stringify(boards));

  r = await fetch(`${BASE}/api/v1/boards/test1/threads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subject: '最初のスレ', from: '名無し#tripkey', mail: '',
      message: 'こんにちは😀\n>>1 自分宛て',
    }),
  });
  const created = await r.json();
  check('api create thread', r.status === 201 && created.no === 1, JSON.stringify(created));
  const key = created.key;

  // Legacy Shift_JIS post, as a dedicated browser sends it.
  const sjisBytes = [0x82,0xb1,0x82,0xf1,0x82,0xc9,0x82,0xbf,0x82,0xcd,0x90,0xa2,0x8a,0x45];
  const pct = sjisBytes.map((b) => '%' + b.toString(16).padStart(2, '0')).join('');
  r = await fetch(`${BASE}/test/bbs.cgi`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `bbs=test1&key=${key}&FROM=&mail=sage&MESSAGE=${pct}`,
  });
  const legacyBody = sjis(await r.arrayBuffer());
  check('legacy sjis reply', legacyBody.includes('2ch_X:true'), legacyBody);

  r = await fetch(`${BASE}/test1/subject.txt`);
  const subject = sjis(await r.arrayBuffer());
  check('subject.txt sjis + count', subject.includes('最初のスレ (2)'), subject);

  r = await fetch(`${BASE}/test1/dat/${key}.dat`);
  const dat = sjis(await r.arrayBuffer());
  check('dat emoji as entity', dat.includes('&#128512;'), dat);
  check('dat sjis reply decoded', dat.includes('こんにちは世界'), dat);
  check('trip applied', /◆[a-zA-Z0-9./]{10}/.test(dat), dat);

  r = await fetch(`${BASE}/test1/dat/${key}.dat`, { headers: { Range: 'bytes=0-9' } });
  check('dat range', r.status === 206 && (await r.arrayBuffer()).byteLength === 10);

  r = await fetch(`${BASE}/api/v1/boards/test1/search?q=${encodeURIComponent('世界')}`);
  const search = await r.json();
  check('api search', search.hits.length === 1 && search.hits[0].no === 2, JSON.stringify(search));

  const mcp = async (method, params) => {
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };
  let m = await mcp('initialize', { protocolVersion: '2025-03-26' });
  check('mcp initialize', m.result.serverInfo.name === 'kizuna-worker');
  m = await mcp('tools/list');
  check('mcp tools/list', m.result.tools.some((t) => t.name === 'reply'));
  check('mcp has no admin tools',
    !m.result.tools.some((t) => t.name.startsWith('admin_')));
  m = await mcp('tools/call', {
    name: 'reply',
    arguments: { bbs: 'test1', key, message: 'MCPから返信' },
  });
  check('mcp reply', m.result.structuredContent.no === 3, JSON.stringify(m));
  m = await mcp('tools/call', {
    name: 'read_thread', arguments: { bbs: 'test1', key },
  });
  check('mcp read_thread', m.result.structuredContent.rescount === 3);

  r = await fetch(`${BASE}/test1/`);
  check('board page', (await r.text()).includes('最初のスレ'));
  r = await fetch(`${BASE}/test/read.cgi/test1/${key}/`);
  const threadHtml = await r.text();
  check('thread page anchor', threadHtml.includes('class="anchor"'), threadHtml.slice(0, 200));

  // No management surface on the public Worker.
  for (const [name, path, options] of [
    ['create board', '/api/v1/boards', { method: 'POST', body: '{}' }],
    ['delete posts', `/api/v1/boards/test1/threads/${key}/delete-posts`, { method: 'POST', body: '{}' }],
    ['archive', `/api/v1/boards/test1/threads/${key}/archive`, { method: 'POST', body: '{}' }],
    ['restore', '/api/v1/boards/test1/restore', { method: 'POST', body: '{}' }],
    ['import', '/api/v1/boards/test1/import', { method: 'POST', body: '{}' }],
    ['delete thread', `/api/v1/boards/test1/threads/${key}`, { method: 'DELETE' }],
    ['put file', '/api/v1/files/test1/subject.txt', { method: 'PUT', body: 'x' }],
    ['delete file', '/api/v1/files/test1/subject.txt', { method: 'DELETE' }],
  ]) {
    r = await fetch(BASE + path, options);
    check(`no admin route: ${name}`, r.status === 404, String(r.status));
  }

  // Legacy admin commands are gone too: naming yourself 削除 is just a post.
  const del = new URLSearchParams({
    bbs: 'test1', key, FROM: '削除', mail: '#kizuna', MESSAGE: '>>3',
    charset: 'utf-8',
  });
  r = await fetch(`${BASE}/test/bbs.cgi`, { method: 'POST', body: del });
  check('legacy admin command is a normal post',
    sjis(await r.arrayBuffer()).includes('2ch_X:true'));
  r = await fetch(`${BASE}/test1/dat/${key}.dat`);
  const dat2 = sjis(await r.arrayBuffer());
  check('post 3 untouched', dat2.split('\n')[2].includes('MCPから返信'), dat2);

  console.log(`\nPASS ${passed} checks`);
} finally {
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
}

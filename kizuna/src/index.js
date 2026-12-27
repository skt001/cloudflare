// kizuna: public Worker. Reading and posting only, no management
// surface and no secrets. Management lives in the admin Worker.

import {
  BoardError,
  BoardWriter,
  KIZUNA_JS,
  boardExists,
  ensureSchema,
  getSetting,
  getThread,
  getThreads,
  listBoards,
  listFiles,
  parseDat,
  readFile,
  runWrite,
  searchPosts,
  sjisDecode,
  sjisEncode,
  statFile,
  utf8Decoder,
  validBoard,
  readFileRange,
} from './board-core.js';

export { BoardWriter };

// ---------- rendering ----------

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fillTemplate(template, values) {
  let out = template;
  for (const [k, v] of Object.entries(values)) {
    out = out.split(`[[${k}]]`).join(String(v));
  }
  return out;
}

function renderMessage(message) {
  return message
    .replace(/&gt;&gt;(\d+)/g, '<a href="#res$1" class="anchor">&gt;&gt;$1</a>')
    .replace(
      /(https?:\/\/[^\s<"]+)/g,
      '<a href="$1" rel="nofollow">$1</a>',
    );
}

function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
      }
    }
  }
  return out;
}

async function renderBoardPage(env, bbs, request) {
  const setting = await getSetting(env, bbs);
  const templateFile = await readFile(env, `${bbs}/bbs.html`);
  const template = templateFile
    ? utf8Decoder.decode(templateFile.bytes)
    : DEFAULT_BBS_HTML;
  const threads = await getThreads(env, bbs);
  const rows = threads
    .map((t, i) =>
      fillTemplate(setting.bbsHtml, {
        no: i + 1,
        bbs,
        key: t.key,
        subject: t.subject,
        rescount: t.rescount,
      }),
    )
    .join('\n');
  const cookies = parseCookies(request);
  return fillTemplate(template, {
    title: escapeHtml(setting.title),
    threadlist: rows,
    bbs,
    cookie_name: escapeHtml(cookies.NAME || ''),
    cookie_mail: escapeHtml(cookies.MAIL || ''),
  });
}

async function renderThreadPage(env, bbs, key, range, request, origin) {
  const setting = await getSetting(env, bbs);
  const thread = await getThread(env, bbs, key);
  if (!thread) return null;
  let posts = thread.posts;
  if (range) {
    const m = range.match(/^l(\d+)$/);
    const m2 = range.match(/^(\d+)-(\d*)$/);
    const m3 = range.match(/^(\d+)$/);
    if (m) posts = posts.slice(-Number(m[1]));
    else if (m2)
      posts = posts.filter(
        (p) => p.no >= Number(m2[1]) && (!m2[2] || p.no <= Number(m2[2])),
      );
    else if (m3) posts = posts.filter((p) => p.no === Number(m3[1]));
  }
  const rows = posts
    .filter((p) => p.date !== 'あぼーん')
    .map((p) => {
      const nameHtml = /^https?:\/\//.test(p.mail)
        ? `<a href="${escapeHtml(p.mail)}">${p.name}</a>`
        : p.name;
      return fillTemplate(setting.threadHtml, {
        no: p.no,
        FROM_String: nameHtml,
        date: p.date,
        mail: p.mail === 'sage' ? '' : escapeHtml(p.mail),
        MESSAGE: renderMessage(p.message),
      });
    })
    .join('\n');
  const templateFile = await readFile(env, `${bbs}/thread.html`);
  const template = templateFile
    ? utf8Decoder.decode(templateFile.bytes)
    : DEFAULT_THREAD_HTML;
  const cookies = parseCookies(request);
  const readonly = thread.archived || thread.rescount >= setting.maxRes;
  return fillTemplate(template, {
    subject: thread.subject,
    thread: rows,
    bbs,
    key,
    URL: origin + '/',
    readonly: readonly ? 'readonly' : '',
    cookie_name: escapeHtml(cookies.NAME || ''),
    cookie_mail: escapeHtml(cookies.MAIL || ''),
  });
}

// ---------- legacy 2ch endpoints ----------

function contentType(path) {
  if (path.endsWith('.dat') || path.endsWith('subject.txt'))
    return 'text/plain; charset=shift_jis';
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  if (path.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

async function serveFile(env, path, request) {
  const meta = await statFile(env, path);
  if (!meta) return null;
  const etag = `"${meta.size}-${meta.version}-${meta.updated_at}"`;
  const headers = {
    'Content-Type': contentType(path),
    ETag: etag,
    'Last-Modified': new Date(meta.updated_at).toUTCString(),
    'Accept-Ranges': 'bytes',
  };
  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  const range = request.headers.get('Range');
  const m = range && range.match(/^bytes=(\d*)-(\d*)$/);
  if (m && meta.size > 0) {
    let start = m[1] === '' ? Math.max(0, meta.size - Number(m[2])) : Number(m[1]);
    let end = m[1] === '' || m[2] === '' ? meta.size - 1 : Number(m[2]);
    if (start > end || start >= meta.size) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${meta.size}` },
      });
    }
    end = Math.min(end, meta.size - 1);
    const part = await readFileRange(env, path, start, end);
    return new Response(part.bytes, {
      status: 206,
      headers: {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${meta.size}`,
        'Content-Length': String(part.bytes.length),
      },
    });
  }
  const file = await readFile(env, path);
  return new Response(file.bytes, {
    headers: { ...headers, 'Content-Length': String(file.bytes.length) },
  });
}

function percentDecodeBytes(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (s[i] === '+') {
      bytes.push(0x20);
    } else {
      bytes.push(s.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

async function parseForm(request) {
  const raw = utf8Decoder.decode(await request.arrayBuffer());
  const byteFields = {};
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const i = pair.indexOf('=');
    const name = i >= 0 ? pair.slice(0, i) : pair;
    const value = i >= 0 ? pair.slice(i + 1) : '';
    byteFields[decodeURIComponent(name)] = percentDecodeBytes(value);
  }
  const charsetField = byteFields.charset
    ? utf8Decoder.decode(byteFields.charset).toLowerCase()
    : '';
  const contentTypeHeader = request.headers.get('Content-Type') || '';
  const useUtf8 =
    charsetField.includes('utf') || /charset=utf-?8/i.test(contentTypeHeader);
  const fields = {};
  for (const [k, v] of Object.entries(byteFields)) {
    fields[k] = useUtf8 ? utf8Decoder.decode(v) : sjisDecode(v);
  }
  return fields;
}

function sjisPage(html, extraHeaders = {}) {
  return new Response(sjisEncode(html), {
    headers: {
      'Content-Type': 'text/html; charset=shift_jis',
      'Cache-Control': 'no-cache',
      ...extraHeaders,
    },
  });
}

function legacyError(message) {
  return sjisPage(
    `<!DOCTYPE html><html lang="ja"><head><meta charset="shift_jis"><title>ＥＲＲＯＲ</title></head>` +
      `<body><!-- 2ch_X:error --><p>ＥＲＲＯＲ：${escapeHtml(message)}</p></body></html>`,
  );
}

function legacySuccess(bbs, key, from, mail) {
  const expires = new Date(Date.now() + 180 * 24 * 3600 * 1000).toUTCString();
  const headers = new Headers({
    'Content-Type': 'text/html; charset=shift_jis',
    'Cache-Control': 'no-cache',
  });
  headers.append(
    'Set-Cookie',
    `NAME=${encodeURIComponent(from || '')}; Expires=${expires}; Path=/`,
  );
  headers.append(
    'Set-Cookie',
    `MAIL=${encodeURIComponent(mail || '')}; Expires=${expires}; Path=/`,
  );
  const html =
    `<!DOCTYPE html><html lang="ja"><head><meta charset="shift_jis">` +
    `<meta http-equiv="refresh" content="1;url=../test/read.cgi/${bbs}/${key}/">` +
    `<title>書き込みました</title></head>` +
    `<body><!-- 2ch_X:true --><p>書き込みました。</p></body></html>`;
  return new Response(sjisEncode(html), { headers });
}

async function handleBbsCgi(env, request) {
  const fields = await parseForm(request);
  if (fields.url || fields.password) {
    return legacyError('投稿できません');
  }
  // No legacy admin commands: management goes through the API/MCP
  // token only. A post naming itself 削除 is just a post.
  try {
    const result = await runWrite(env, fields.bbs, 'post', {
      bbs: fields.bbs,
      key: fields.key || '',
      subject: fields.subject || '',
      from: fields.FROM || '',
      mail: fields.mail || '',
      message: fields.MESSAGE || '',
    });
    return legacySuccess(result.bbs, result.key, fields.FROM, fields.mail);
  } catch (e) {
    if (e instanceof BoardError) return legacyError(e.message);
    throw e;
  }
}

// ---------- JSON API ----------

function jsonError(message, status = 400) {
  return Response.json({ error: message }, { status });
}

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'kizuna-worker API', version: '0.1.0' },
  paths: {
    '/api/v1/boards': { get: {} },
    '/api/v1/boards/{bbs}/threads': { get: {}, post: {} },
    '/api/v1/boards/{bbs}/threads/{key}': { get: {} },
    '/api/v1/boards/{bbs}/threads/{key}/posts': { post: {} },
    '/api/v1/boards/{bbs}/search': { get: {} },
    '/api/v1/boards/{bbs}/kako': { get: {} },
    '/api/v1/files': { get: {} },
    '/api/v1/files/{path}': { get: {} },
    '/mcp': { post: {} },
  },
};

async function handleApi(env, request, segments, url) {
  const method = request.method;
  const body =
    method === 'POST'
      ? await request.clone().json().catch(() => null)
      : null;
  try {
    if (segments[0] === 'health') return Response.json({ ok: true });
    if (segments[0] === 'openapi.json') return Response.json(OPENAPI);

    if (segments[0] === 'boards' && segments.length === 1) {
      if (method === 'GET') return Response.json({ boards: await listBoards(env) });
    }

    if (segments[0] === 'boards' && segments.length >= 2) {
      const bbs = segments[1];
      if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
        return jsonError('板がありません', 404);
      }
      if (segments[2] === 'threads' && segments.length === 3) {
        if (method === 'GET') {
          return Response.json({ bbs, threads: await getThreads(env, bbs) });
        }
        if (method === 'POST') {
          const r = await runWrite(env, bbs, 'post', { bbs, key: '', ...body });
          return Response.json(r, { status: 201 });
        }
      }
      if (segments[2] === 'threads' && segments.length === 4) {
        const key = segments[3];
        if (method === 'GET') {
          const thread = await getThread(env, bbs, key);
          if (!thread) return jsonError('スレッドがありません', 404);
          const from = Number(url.searchParams.get('from') || 1);
          const to = Number(url.searchParams.get('to') || thread.rescount);
          thread.posts = thread.posts.filter((p) => p.no >= from && p.no <= to);
          return Response.json(thread);
        }
      }
      if (segments[2] === 'threads' && segments[4] === 'posts' && method === 'POST') {
        const r = await runWrite(env, bbs, 'post', {
          bbs,
          key: segments[3],
          subject: '',
          ...body,
        });
        return Response.json(r, { status: 201 });
      }
      if (segments[2] === 'search' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        if (!q) return jsonError('q が必要です');
        return Response.json({ bbs, q, hits: await searchPosts(env, bbs, q) });
      }
      if (segments[2] === 'kako' && method === 'GET') {
        const files = await listFiles(env, `${bbs}/kako/`);
        return Response.json({
          bbs,
          archived: files.map((f) => ({
            key: (f.path.match(/(\d+)\.dat$/) || [])[1],
            path: f.path,
            size: f.size,
          })),
        });
      }
    }

    if (segments[0] === 'files') {
      if (segments.length === 1 && method === 'GET') {
        const prefix = url.searchParams.get('prefix') || '';
        return Response.json({ files: await listFiles(env, prefix) });
      }
      const path = segments.slice(1).join('/');
      if (!path || path.includes('..')) return jsonError('パスが不正です');
      if (method === 'GET') {
        const res = await serveFile(env, path, request);
        return res || jsonError('ファイルがありません', 404);
      }
    }
    return jsonError('そのAPIはありません', 404);
  } catch (e) {
    if (e instanceof BoardError) return jsonError(e.message);
    throw e;
  }
}

// ---------- MCP ----------

const MCP_TOOLS = [
  {
    name: 'list_boards',
    description: 'List boards on this kizuna instance.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_threads',
    description: 'List threads of a board, newest bump first.',
    inputSchema: {
      type: 'object',
      properties: { bbs: { type: 'string' } },
      required: ['bbs'],
    },
  },
  {
    name: 'read_thread',
    description: 'Read posts of a thread. Archived threads are read too.',
    inputSchema: {
      type: 'object',
      properties: {
        bbs: { type: 'string' },
        key: { type: 'string' },
        from: { type: 'number' },
        to: { type: 'number' },
      },
      required: ['bbs', 'key'],
    },
  },
  {
    name: 'search_posts',
    description: 'Search posts of a board by substring.',
    inputSchema: {
      type: 'object',
      properties: { bbs: { type: 'string' }, q: { type: 'string' } },
      required: ['bbs', 'q'],
    },
  },
  {
    name: 'create_thread',
    description: 'Create a new thread.',
    inputSchema: {
      type: 'object',
      properties: {
        bbs: { type: 'string' },
        subject: { type: 'string' },
        from: { type: 'string' },
        mail: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['bbs', 'subject', 'message'],
    },
  },
  {
    name: 'reply',
    description: 'Reply to a thread. mail "sage" posts without bumping.',
    inputSchema: {
      type: 'object',
      properties: {
        bbs: { type: 'string' },
        key: { type: 'string' },
        from: { type: 'string' },
        mail: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['bbs', 'key', 'message'],
    },
  },
  {
    name: 'list_files',
    description: 'List the raw files behind the board (subject.txt, dat, kako, templates).',
    inputSchema: {
      type: 'object',
      properties: { prefix: { type: 'string' } },
    },
  },
];

async function callMcpTool(env, name, args) {
  switch (name) {
    case 'list_boards':
      return { boards: await listBoards(env) };
    case 'list_threads':
      return { bbs: args.bbs, threads: await getThreads(env, args.bbs) };
    case 'read_thread': {
      const thread = await getThread(env, args.bbs, args.key);
      if (!thread) throw new BoardError('スレッドがありません');
      if (args.from || args.to) {
        thread.posts = thread.posts.filter(
          (p) => p.no >= (args.from || 1) && p.no <= (args.to || thread.rescount),
        );
      }
      return thread;
    }
    case 'search_posts':
      return { hits: await searchPosts(env, args.bbs, args.q) };
    case 'create_thread':
      return runWrite(env, args.bbs, 'post', { key: '', subject: '', from: '', mail: '', ...args });
    case 'reply':
      return runWrite(env, args.bbs, 'post', { subject: '', from: '', mail: '', ...args });
    case 'list_files':
      return { files: await listFiles(env, args.prefix || '') };
    default:
      throw new BoardError(`unknown tool: ${name}`);
  }
}

async function handleMcp(env, request) {
  if (request.method !== 'POST') {
    return jsonError('MCP endpoint accepts POST (stateless)', 405);
  }
  const rpc = await request.json().catch(() => null);
  if (!rpc || rpc.jsonrpc !== '2.0') {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400 },
    );
  }
  const reply = (result) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  switch (rpc.method) {
    case 'initialize':
      return reply({
        protocolVersion: rpc.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'kizuna-worker', version: '0.1.0' },
      });
    case 'notifications/initialized':
      return new Response(null, { status: 202 });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: MCP_TOOLS });
    case 'tools/call': {
      try {
        const result = await callMcpTool(
          env,
          rpc.params?.name,
          rpc.params?.arguments || {},
        );
        return reply({
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        });
      } catch (e) {
        return reply({
          content: [{ type: 'text', text: e.message }],
          isError: true,
        });
      }
    }
    default:
      return Response.json({
        jsonrpc: '2.0',
        id: rpc.id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      });
  }
}

// ---------- router ----------

export default {
  async fetch(request, env) {
    await ensureSchema(env);
    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (segments[0] === 'mcp') return handleMcp(env, request);
    if (segments[0] === 'api' && segments[1] === 'v1') {
      return handleApi(env, request, segments.slice(2), url);
    }
    if (segments[0] === 'test' && segments[1] === 'bbs.cgi') {
      if (request.method !== 'POST') return legacyError('POSTのみです');
      return handleBbsCgi(env, request);
    }
    if (segments[0] === 'test' && segments[1] === 'kizuna.js') {
      return new Response(KIZUNA_JS, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
      });
    }
    if (segments[0] === 'test' && segments[1] === 'read.cgi') {
      const [, , bbs, key, range] = segments;
      if (!bbs || !key || !(await boardExists(env, bbs))) {
        return legacyError('スレッドがありません');
      }
      const html = await renderThreadPage(env, bbs, key, range, request, url.origin);
      if (!html) return legacyError('スレッドがありません');
      return new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (segments.length === 0) {
      const boards = await listBoards(env);
      const items = boards
        .map(
          (b) =>
            `<li><a href="/${b.bbs}/">${escapeHtml(b.title)}</a> (${b.bbs}, ${b.threads}スレッド)</li>`,
        )
        .join('\n');
      return new Response(
        `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>絆板</title></head><body><h1>絆板</h1><ul>${items}</ul></body></html>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    }
    const bbs = segments[0];
    if (validBoard(bbs) && (await boardExists(env, bbs))) {
      if (segments.length === 1) {
        if (!url.pathname.endsWith('/')) {
          return Response.redirect(url.origin + '/' + bbs + '/', 301);
        }
        return new Response(await renderBoardPage(env, bbs, request), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      const res = await serveFile(env, segments.join('/'), request);
      if (res) return res;
    }
    return new Response('Not Found', { status: 404 });
  },
};

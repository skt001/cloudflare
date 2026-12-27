// futaba: public Worker. Reading, posting, and delete-key removal only;
// no management surface and no secrets. Management lives in futaba-admin.

import {
  BoardError,
  BoardWriter,
  boardExists,
  ensureSchema,
  escapeHtml,
  getSetting,
  getThread,
  getThreads,
  listBoards,
  listFiles,
  readFile,
  readFileRange,
  readLog,
  readTree,
  renderResPage,
  runWrite,
  searchPosts,
  statFile,
  utf8Decoder,
  validBoard,
} from './board-core.js';

export { BoardWriter };

const MIME = {
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
};

function mimeOf(path) {
  const m = path.match(/\.[a-z0-9]+$/i);
  return (m && MIME[m[0].toLowerCase()]) || 'application/octet-stream';
}

async function serveFile(env, path, request) {
  const range = request.headers.get('Range');
  const stat = await statFile(env, path);
  if (!stat) return null;
  const etag = `"${stat.version}-${stat.size}"`;
  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag } });
  }
  const headers = {
    'Content-Type': mimeOf(path),
    ETag: etag,
    'Last-Modified': new Date(stat.updated_at).toUTCString(),
    'Accept-Ranges': 'bytes',
  };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] === '' ? Math.max(0, stat.size - Number(m[2])) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? stat.size - 1 : Number(m[2]);
      if (start > end || start >= stat.size) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
      }
      end = Math.min(end, stat.size - 1);
      const file = await readFileRange(env, path, start, end);
      return new Response(file.bytes, {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }
  }
  const file = await readFile(env, path);
  return new Response(file.bytes, {
    headers: { ...headers, 'Content-Length': String(stat.size) },
  });
}

function errorPage(message) {
  return new Response(
    `<html><head><meta charset="utf-8"><title>エラー</title></head>` +
    `<body bgcolor="#FFFFEE" text="#800000"><br><br><hr size="1"><br><br>` +
    `<center><font color="red" size="5"><b>${message}<br><br>` +
    `<a href="futaba.htm">リロード</a></b></font></center>` +
    `<br><br><hr size="1"></body></html>`,
    { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || '';
}

async function postFromForm(env, bbs, request) {
  const form = await request.formData();
  const mode = String(form.get('mode') || '');
  if (mode === 'usrdel') {
    const numbers = [];
    for (const [key, value] of form.entries()) {
      if (value === 'delete' && /^\d+$/.test(key)) numbers.push(Number(key));
    }
    await runWrite(env, bbs, 'userDelete', {
      bbs,
      numbers,
      pwd: String(form.get('pwd') || ''),
      onlyimg: form.get('onlyimgdel') === 'on',
    });
    return redirectBoard();
  }
  if (mode !== 'regist') return errorPage('不正な投稿をしないで下さい');
  let image = null;
  const upfile = form.get('upfile');
  if (upfile && typeof upfile === 'object' && upfile.size > 0) {
    image = { bytes: new Uint8Array(await upfile.arrayBuffer()), name: upfile.name || '' };
  }
  const result = await runWrite(env, bbs, 'post', {
    bbs,
    resto: String(form.get('resto') || ''),
    name: String(form.get('name') || ''),
    email: String(form.get('email') || ''),
    sub: String(form.get('sub') || ''),
    com: String(form.get('com') || ''),
    pwd: String(form.get('pwd') || ''),
    textonly: form.get('textonly') === 'on',
    image,
    ip: clientIp(request),
  });
  const headers = { 'Content-Type': 'text/html; charset=utf-8' };
  const cookies = [
    `pwdc=${encodeURIComponent(result.pwd)}; Max-Age=${7 * 24 * 3600}; Path=/${bbs}/`,
    `namec=${encodeURIComponent(String(form.get('name') || ''))}; Max-Age=${7 * 24 * 3600}; Path=/${bbs}/`,
  ];
  return new Response(
    `<html><head><meta charset="utf-8">` +
    `<meta http-equiv="refresh" content="1;URL=futaba.htm"></head>` +
    `<body>画面を切り替えます</body></html>`,
    { headers: [...Object.entries(headers), ...cookies.map((c) => ['Set-Cookie', c])] },
  );
}

function redirectBoard() {
  return new Response(
    `<html><head><meta charset="utf-8">` +
    `<meta http-equiv="refresh" content="0;URL=futaba.htm"></head><body></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

// ---------- JSON API ----------

function jsonError(message, status = 400) {
  return Response.json({ error: message }, { status });
}

function decodeImage(body) {
  if (!body.imageBase64) return null;
  const bin = atob(body.imageBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, name: body.imageName || '' };
}

async function handleApi(env, request, url, segments) {
  const method = request.method;
  let body = {};
  if (method === 'POST') body = await request.json().catch(() => ({}));
  try {
    if (segments[0] === 'health') return Response.json({ ok: true });
    if (segments[0] === 'openapi.json') return Response.json(OPENAPI);
    if (segments[0] === 'boards' && segments.length === 1 && method === 'GET') {
      return Response.json({ boards: await listBoards(env) });
    }
    if (segments[0] === 'boards' && segments.length >= 2) {
      const bbs = segments[1];
      if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
        return jsonError('板がありません', 404);
      }
      if (segments[2] === 'threads' && segments.length === 3) {
        if (method === 'GET') {
          return Response.json(await getThreads(env, bbs, Number(url.searchParams.get('page') || 0)));
        }
        if (method === 'POST') {
          const r = await runWrite(env, bbs, 'post', {
            bbs, resto: '', name: body.name || '', email: body.email || '',
            sub: body.sub || '', com: body.com || '', pwd: body.pwd || '',
            textonly: !!body.textonly, image: decodeImage(body), ip: clientIp(request),
          });
          return Response.json(r, { status: 201 });
        }
      }
      if (segments[2] === 'threads' && segments.length === 4 && method === 'GET') {
        const thread = await getThread(env, bbs, segments[3]);
        if (!thread) return jsonError('スレッドがありません', 404);
        return Response.json(thread);
      }
      if (segments[2] === 'threads' && segments[4] === 'posts' && method === 'POST') {
        const r = await runWrite(env, bbs, 'post', {
          bbs, resto: segments[3], name: body.name || '', email: body.email || '',
          sub: body.sub || '', com: body.com || '', pwd: body.pwd || '',
          textonly: true, image: decodeImage(body), ip: clientIp(request),
        });
        return Response.json(r, { status: 201 });
      }
      if (segments[2] === 'search' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        if (!q) return jsonError('q が必要です');
        return Response.json({ bbs, q, hits: await searchPosts(env, bbs, q) });
      }
      if (segments[2] === 'delete' && method === 'POST') {
        const r = await runWrite(env, bbs, 'userDelete', {
          bbs, numbers: body.numbers || [], pwd: body.pwd || '',
          onlyimg: !!body.onlyimg,
        });
        return Response.json(r);
      }
    }
    if (segments[0] === 'files' && method === 'GET') {
      if (segments.length === 1) {
        return Response.json({ files: await listFiles(env, url.searchParams.get('prefix') || '') });
      }
      const path = segments.slice(1).join('/');
      if (!path || path.includes('..')) return jsonError('パスが不正です');
      const res = await serveFile(env, path, request);
      return res || jsonError('ファイルがありません', 404);
    }
    return jsonError('そのAPIはありません', 404);
  } catch (e) {
    if (e instanceof BoardError) return jsonError(e.message);
    throw e;
  }
}

const OPENAPI = {
  openapi: '3.0.0',
  info: { title: 'futaba', version: '0.1.0' },
  paths: {
    '/api/v1/boards': { get: {} },
    '/api/v1/boards/{bbs}/threads': { get: {}, post: {} },
    '/api/v1/boards/{bbs}/threads/{no}': { get: {} },
    '/api/v1/boards/{bbs}/threads/{no}/posts': { post: {} },
    '/api/v1/boards/{bbs}/search': { get: {} },
    '/api/v1/boards/{bbs}/delete': { post: {} },
    '/api/v1/files': { get: {} },
    '/api/v1/files/{path}': { get: {} },
  },
};

// ---------- MCP ----------

const MCP_TOOLS = [
  { name: 'list_boards', description: 'List boards on this futaba instance.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'list_threads', description: 'List threads of a board, newest bump first.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, page: { type: 'number' } }, required: ['bbs'] } },
  { name: 'read_thread', description: 'Read a thread and its replies.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, no: { type: 'number' } }, required: ['bbs', 'no'] } },
  { name: 'search_posts', description: 'Search posts of a board by substring.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, q: { type: 'string' } }, required: ['bbs', 'q'] } },
  { name: 'create_thread',
    description: 'Create a thread. An image (imageBase64) is required unless textonly is true.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, sub: { type: 'string' }, com: { type: 'string' },
      name: { type: 'string' }, email: { type: 'string' }, pwd: { type: 'string' },
      textonly: { type: 'boolean' }, imageBase64: { type: 'string' },
      imageName: { type: 'string' } }, required: ['bbs', 'com'] } },
  { name: 'reply', description: 'Reply to a thread. email "sage" posts without bumping.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, no: { type: 'number' }, com: { type: 'string' },
      name: { type: 'string' }, email: { type: 'string' }, pwd: { type: 'string' },
      imageBase64: { type: 'string' }, imageName: { type: 'string' } },
      required: ['bbs', 'no', 'com'] } },
  { name: 'delete_post', description: 'Delete your own post with its delete key.',
    inputSchema: { type: 'object', properties: {
      bbs: { type: 'string' }, numbers: { type: 'array', items: { type: 'number' } },
      pwd: { type: 'string' }, onlyimg: { type: 'boolean' } },
      required: ['bbs', 'numbers', 'pwd'] } },
  { name: 'list_files', description: 'List the raw files behind the board.',
    inputSchema: { type: 'object', properties: { prefix: { type: 'string' } } } },
];

async function callMcpTool(env, request, name, args) {
  const needBoard = async () => {
    if (!validBoard(args.bbs) || !(await boardExists(env, args.bbs))) {
      throw new BoardError('板がありません');
    }
  };
  switch (name) {
    case 'list_boards':
      return { boards: await listBoards(env) };
    case 'list_threads':
      await needBoard();
      return getThreads(env, args.bbs, Number(args.page || 0));
    case 'read_thread': {
      await needBoard();
      const thread = await getThread(env, args.bbs, args.no);
      if (!thread) throw new BoardError('スレッドがありません');
      return thread;
    }
    case 'search_posts':
      await needBoard();
      return { hits: await searchPosts(env, args.bbs, args.q || '') };
    case 'create_thread':
      await needBoard();
      return runWrite(env, args.bbs, 'post', {
        bbs: args.bbs, resto: '', name: args.name || '', email: args.email || '',
        sub: args.sub || '', com: args.com || '', pwd: args.pwd || '',
        textonly: !!args.textonly, image: decodeImage(args), ip: clientIp(request),
      });
    case 'reply':
      await needBoard();
      return runWrite(env, args.bbs, 'post', {
        bbs: args.bbs, resto: String(args.no), name: args.name || '',
        email: args.email || '', sub: args.sub || '', com: args.com || '',
        pwd: args.pwd || '', textonly: true, image: decodeImage(args),
        ip: clientIp(request),
      });
    case 'delete_post':
      await needBoard();
      return runWrite(env, args.bbs, 'userDelete', {
        bbs: args.bbs, numbers: args.numbers || [], pwd: args.pwd || '',
        onlyimg: !!args.onlyimg,
      });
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
        serverInfo: { name: 'futaba-worker', version: '0.1.0' },
      });
    case 'notifications/initialized':
      return new Response(null, { status: 202 });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: MCP_TOOLS });
    case 'tools/call': {
      try {
        const result = await callMcpTool(env, request, rpc.params?.name, rpc.params?.arguments || {});
        return reply({
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default:
      return Response.json({
        jsonrpc: '2.0', id: rpc.id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      });
  }
}

// ---------- router ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      await ensureSchema(env);
      if (path === '/mcp') return handleMcp(env, request);
      if (path.startsWith('/api/v1/')) {
        const segments = path.slice('/api/v1/'.length).split('/')
          .filter(Boolean).map(decodeURIComponent);
        return handleApi(env, request, url, segments);
      }
      if (path === '/' || path === '') {
        const boards = await listBoards(env);
        const items = boards.map((b) =>
          `<li><a href="${b.bbs}/">${escapeHtml(b.title)}</a> (${b.threads}スレッド)</li>`).join('\n');
        return new Response(
          `<html><head><meta charset="utf-8"><title>futaba</title></head>` +
          `<body bgcolor="#FFFFEE" text="#800000"><h1>futaba</h1><ul>${items}</ul></body></html>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
      const m = /^\/([^/]+)(\/.*)?$/.exec(path);
      if (!m) return new Response('Not Found\n', { status: 404 });
      const bbs = decodeURIComponent(m[1]);
      const rest = m[2] || '/';
      if (!validBoard(bbs) || !(await boardExists(env, bbs))) {
        return new Response('Not Found\n', { status: 404 });
      }
      if (rest === '/futaba.php') {
        if (request.method === 'POST') return postFromForm(env, bbs, request);
        const res = url.searchParams.get('res');
        if (res) {
          const setting = await getSetting(env, bbs);
          const log = await readLog(env, bbs);
          const tree = await readTree(env, bbs);
          const posts = new Map(log.map((p) => [p.no, p]));
          const logIndex = new Map(log.map((p, i) => [p.no, i]));
          const html = await renderResPage(env, bbs, setting, posts, tree, Number(res), logIndex);
          return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        return redirectBoard();
      }
      const filePath = rest === '/' ? `${bbs}/futaba.htm` : `${bbs}${rest}`;
      if (filePath.includes('..')) return new Response('Not Found\n', { status: 404 });
      const res = await serveFile(env, decodeURIComponent(filePath), request);
      return res || new Response('Not Found\n', { status: 404 });
    } catch (e) {
      if (e instanceof BoardError) return errorPage(e.message);
      console.error(e);
      return new Response('Internal Server Error\n', { status: 500 });
    }
  },
};

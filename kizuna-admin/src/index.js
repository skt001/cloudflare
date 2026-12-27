// kizuna-admin: kizuna の管理用 Worker。
//
// 認証は HTTP Basic 認証。ID はメールアドレスっぽい文字列なら何でもよく
// (形の判定は HTML 仕様(WHATWG)の「valid email address」の正規表現で見る)、
// 実質はパスワードのみで認証する。パスワードは ADMIN_PASSWORD シークレットと
// 照合し、未設定なら全て拒否する。ログイン試行は ADMIN_DB の access_log に
// 残す(README 参照)。総当たりへのレート制限はない。必要に応じて認証を
// 強化して使用すること。
//
// kizuna 本体には管理画面を持たせず、ここに集約する。板の論理は本体の
// board-core.js のコピー(src/kizuna/)を使い、管理操作は admin-ops.js にある。
// 管理操作は D1 へ直接書くため、投稿と同時実行すると競合し得る。
// 板が静かなときに実行すること。

// kizuna の板論理は本体リポジトリの board-core.js のコピー(src/kizuna/)。
// 管理操作だけは admin-ops.js としてこちらに置く。
import {
  BoardError as KizunaError,
  ensureSchema as kizunaEnsureSchema,
  getThreads as kizunaGetThreads,
  listBoards as kizunaListBoards,
} from "./kizuna/board-core.js";
import { runAdminOp as kizunaRunAdminOp } from "./kizuna/admin-ops.js";

const HTML_TYPE = "text/html; charset=UTF-8";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const LIST_LIMIT = 100;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatJst(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function page(title, body, status = 200) {
  return new Response(
    `<!doctype html>\n<html lang="ja">\n<head>\n<meta charset="UTF-8">\n<title>${escapeHtml(title)}</title>\n` +
    `<style>body{font-family:sans-serif;margin:2em;max-width:1100px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}td.msg{white-space:pre-wrap;word-break:break-all}.flash{background:#eef7ee;border:1px solid #9c9;padding:8px 12px}form{display:inline}</style>\n` +
    `</head>\n<body>\n${body}\n</body>\n</html>\n`,
    { status, headers: { "Content-Type": HTML_TYPE, "Cache-Control": "no-store" } },
  );
}

function notFound() {
  return new Response("Not Found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

// database_id の間違い(プレースホルダのまま・取り違え等)で、対象のデータベースに
// 繋がっていない状態かどうか。対象外の DB ではテーブル自体が存在しない。
function isDbUnavailable(error) {
  const message = String(error?.message ?? error);
  return /no such table|no such column|D1_ERROR|Couldn't find DB|no such database/i.test(message);
}

function unavailablePage(name) {
  return page("未対応", `
<h1>未対応</h1>
<p>${escapeHtml(name)} のデータベースに接続できませんでした。wrangler.jsonc の database_id が対象のデータベースを指していない可能性があります。</p>
<p><a href="/">ダッシュボードへ戻る</a></p>
`, 503);
}

// ---------- 認証 ----------

// メールアドレスっぽさの判定は、cloudflare-simple-ai と同じ WHATWG の
// 「valid email address」の正規表現。RFC 5322 の簡略版で、ドメインに
// ドットは不要だが、ラベルのハイフンの位置などの不正な形は弾く。
// 許可リストはなく、ID はログに残すための名乗りとして扱う。実質の認証はパスワードのみ。
const EMAIL_LIKE = /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function parseBasicAuth(request) {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return null;
  let decoded;
  try {
    const binary = atob(match[1]);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return null;
  return { id: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordMatches(input, expected) {
  const [a, b] = await Promise.all([sha256Hex(input), sha256Hex(expected)]);
  return a === b;
}

async function logAccess(db, request, url, loginId, ok) {
  if (!db) return;
  try {
    await db.prepare("INSERT INTO access_log (at, login_id, ok, ip, path, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(
        Date.now(), loginId, ok ? 1 : 0,
        request.headers.get("CF-Connecting-IP") ?? "",
        url.pathname,
        request.headers.get("User-Agent") ?? "",
      )
      .run();
  } catch {
    // ログの失敗で認証や操作自体は止めない。
  }
}

function redirectWithMessage(message) {
  return new Response(null, {
    status: 303,
    headers: { Location: `/?msg=${encodeURIComponent(message)}`, "Cache-Control": "no-store" },
  });
}

async function dashboard(env, url) {
  const msg = url.searchParams.get("msg");
  const kizuna = await kizunaSection(env.DB);
  const log = await accessLogSection(env.ADMIN_DB);
  return page("kizuna-admin", `
<h1>kizuna-admin</h1>
${msg ? `<p class="flash">${escapeHtml(msg)}</p>` : ""}
${kizuna}
${log}
`);
}

async function accessLogSection(db) {
  if (!db) return `<h2>アクセスログ</h2>\n<p>未対応です(バインディング ADMIN_DB がありません)。</p>`;
  let rows;
  try {
    ({ results: rows } = await db.prepare(
      "SELECT at, login_id, ok, ip, path, user_agent FROM access_log ORDER BY id DESC LIMIT ?",
    ).bind(LIST_LIMIT).all());
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>アクセスログ</h2>\n<p>未対応です(データベースに接続できませんでした。database_id がアクセスログ用のデータベースを指しているか確認してください)。</p>`;
  }
  const trs = rows.map((r) => `<tr>
    <td>${formatJst(r.at)}</td><td>${escapeHtml(r.login_id)}</td><td>${r.ok ? "成功" : "失敗"}</td>
    <td>${escapeHtml(r.ip)}</td><td>${escapeHtml(r.path)}</td><td>${escapeHtml(r.user_agent)}</td>
  </tr>`).join("\n");
  return `<h2>アクセスログ</h2>
<p>ログイン試行の記録です。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>日時(JST)</th><th>ID</th><th>結果</th><th>IP</th><th>パス</th><th>User-Agent</th></tr>
${trs}
</table>`;
}

// ---------- kizuna ----------

async function kizunaSection(db) {
  if (!db) return `<h2>kizuna</h2>\n<p>未対応です(バインディング DB がありません)。</p>`;
  let boards;
  try {
    boards = await kizunaListBoards({ DB: db });
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>kizuna</h2>
<p>files / chunks 表がありません。database_id が kizuna のデータベースを指していることを確認してから初期化してください。</p>
<form method="post" action="/kizuna/init"><button type="submit">kizuna の表を作成</button></form>`;
  }
  const sections = [];
  for (const board of boards) {
    const threads = await kizunaGetThreads({ DB: db }, board.bbs);
    const rows = threads.map((t) => `<tr>
      <td>${escapeHtml(t.key)}</td><td>${escapeHtml(t.subject)}</td><td>${t.rescount}</td>
      <td><form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/archive/${encodeURIComponent(t.key)}" onsubmit="return confirm('このスレッドを倉庫へ移しますか？')"><button type="submit">倉庫</button></form>
      <form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/delete-thread/${encodeURIComponent(t.key)}" onsubmit="return confirm('このスレッドを削除しますか？')"><button type="submit">削除</button></form></td>
    </tr>`).join("\n");
    sections.push(`<h3>${escapeHtml(board.title)} (${escapeHtml(board.bbs)})</h3>
<table>
<tr><th>key</th><th>タイトル</th><th>レス</th><th>操作</th></tr>
${rows}
</table>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/delete-posts">
スレッドkey <input type="text" name="key" size="14">
レス番号 <input type="text" name="numbers" size="14" placeholder="5,10-12">
<button type="submit">レス削除</button>
</form>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/restore" onsubmit="return confirm('subject.txt を dat 一覧から作り直しますか？')"><button type="submit">subject.txt 復帰</button></form>
<form method="post" action="/kizuna/${encodeURIComponent(board.bbs)}/import">
dat URL <input type="text" name="url" size="50">
<label><input type="checkbox" name="firstOnly" value="1"> 1番のみ</label>
<button type="submit">取り込み</button>
</form>`);
  }
  return `<h2>kizuna</h2>
${sections.join("\n")}
<h3>板を作成</h3>
<form method="post" action="/kizuna/boards">
板名 <input type="text" name="bbs" size="16">
タイトル <input type="text" name="title" size="30">
<button type="submit">作成</button>
</form>`;
}

function parseNumbers(text) {
  const numbers = [];
  for (const part of String(text ?? "").split(",")) {
    const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(part);
    if (!m) continue;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let n = from; n <= to; n++) numbers.push(n);
  }
  return numbers;
}

async function routeKizuna(db, request, path, method) {
  const env = { DB: db };
  try {
    if (method === "POST" && path === "/kizuna/init") {
      await kizunaEnsureSchema(env);
      return redirectWithMessage("kizuna の表を作成しました");
    }
    if (method === "POST" && path === "/kizuna/boards") {
      const form = await request.formData();
      const r = await kizunaRunAdminOp(env, "createBoard", {
        bbs: String(form.get("bbs") ?? ""),
        title: String(form.get("title") ?? ""),
      });
      return redirectWithMessage(`板 ${r.bbs} を作成しました`);
    }
    const m = /^\/kizuna\/([^/]+)\/(archive|delete-thread)\/(\d+)$/.exec(path);
    if (method === "POST" && m) {
      const [, bbs, action, key] = m;
      await kizunaRunAdminOp(env, action === "archive" ? "archiveThread" : "deleteThread",
        { bbs: decodeURIComponent(bbs), key });
      return redirectWithMessage(action === "archive" ? "倉庫へ移しました" : "スレッドを削除しました");
    }
    const m2 = /^\/kizuna\/([^/]+)\/(delete-posts|restore|import)$/.exec(path);
    if (method === "POST" && m2) {
      const bbs = decodeURIComponent(m2[1]);
      if (m2[2] === "delete-posts") {
        const form = await request.formData();
        const r = await kizunaRunAdminOp(env, "deletePosts", {
          bbs,
          key: String(form.get("key") ?? ""),
          numbers: parseNumbers(form.get("numbers")),
        });
        return redirectWithMessage(`レスを削除しました(${r.deleted.join(",")})`);
      }
      if (m2[2] === "restore") {
        const r = await kizunaRunAdminOp(env, "restoreSubject", { bbs });
        return redirectWithMessage(`subject.txt を復帰しました(${r.threads}スレッド)`);
      }
      const form = await request.formData();
      const r = await kizunaRunAdminOp(env, "importThread", {
        bbs,
        url: String(form.get("url") ?? ""),
        firstOnly: form.get("firstOnly") === "1",
      });
      return redirectWithMessage(`取り込みました(${r.key}、${r.rescount}レス)`);
    }
  } catch (error) {
    if (error instanceof KizunaError) return redirectWithMessage(error.message);
    throw error;
  }
  return notFound();
}

// ---------- POST の自オリジンチェック ----------

// Basic 認証はブラウザがオリジン単位で自動送信するため、ログイン中に
// 悪意あるサイトのフォームから POST される余地がある。POST のときは
// Origin(なければ Referer)が自オリジンかどうかを確認する。どちらも
// ない場合はブラウザ以外のクライアントとして通す。
function isSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  const source = origin ?? referer;
  if (!source) return true;
  try {
    return new URL(source).host === url.host;
  } catch {
    return false;
  }
}

function forbidden() {
  return new Response("Forbidden\n", {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

// ---------- ルーター ----------

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (method === "GET" && path === "/") return dashboard(env, url);

  if (path.startsWith("/kizuna")) {
    if (!env.DB) return unavailablePage("kizuna");
    try {
      return await routeKizuna(env.DB, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("kizuna");
      throw error;
    }
  }

  return notFound();
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      // パスワードのシークレットが未設定なら、開かずに全て拒否する(フェイルクローズ)。
      if (typeof env.ADMIN_PASSWORD !== "string" || env.ADMIN_PASSWORD === "") {
        return new Response("認証が設定されていません(ADMIN_PASSWORD シークレットが未設定です)。\n", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
        });
      }
      const credentials = parseBasicAuth(request);
      const ok = credentials !== null
        && EMAIL_LIKE.test(credentials.id)
        && (await passwordMatches(credentials.password, env.ADMIN_PASSWORD));
      // 資格情報を持ったリクエスト(=ログイン試行)だけを記録する。
      if (request.headers.get("Authorization")) {
        await logAccess(env.ADMIN_DB, request, url, credentials?.id ?? "", ok);
      }
      if (!ok) {
        return new Response("認証が必要です。\n", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="admin", charset="UTF-8"',
            "Content-Type": "text/plain; charset=UTF-8",
            "Cache-Control": "no-store",
          },
        });
      }
      if (request.method === "POST" && !isSameOrigin(request, url)) {
        return forbidden();
      }
      return await route(request, env, url);
    } catch (error) {
      console.error(error);
      return new Response("サーバーでエラーが発生しました。\n", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
      });
    }
  },
};

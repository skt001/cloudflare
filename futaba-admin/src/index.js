// futaba-admin: futaba の管理用 Worker。
//
// 認証は HTTP Basic 認証。ID はメールアドレスっぽい文字列なら何でもよく
// (形の判定は HTML 仕様(WHATWG)の「valid email address」の正規表現で見る)、
// 実質はパスワードのみで認証する。パスワードは ADMIN_PASSWORD シークレットと
// 照合し、未設定なら全て拒否する。ログイン試行は ADMIN_DB の access_log に
// 残す(README 参照)。総当たりへのレート制限はない。必要に応じて認証を
// 強化して使用すること。
//
// futaba 本体には管理画面を持たせず、ここに集約する。板の論理は本体の
// board-core.js のコピー(src/futaba/)を使い、管理操作は admin-ops.js にある。
// 管理操作は D1 へ直接書くため、投稿と同時実行すると競合し得る。
// 板が静かなときに実行すること。

// futaba の板論理は本体リポジトリの board-core.js のコピー(src/futaba/)。
// 管理操作だけは admin-ops.js としてこちらに置く。
import {
  BoardError as FutabaError,
  ensureSchema as futabaEnsureSchema,
  getThreads as futabaGetThreads,
  listBoards as futabaListBoards,
  readLog as futabaReadLog,
} from "./futaba/board-core.js";
import { runAdminOp as futabaRunAdminOp } from "./futaba/admin-ops.js";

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
  const futaba = await futabaSection(env.DB);
  const log = await accessLogSection(env.ADMIN_DB);
  return page("futaba-admin", `
<h1>futaba-admin</h1>
${msg ? `<p class="flash">${escapeHtml(msg)}</p>` : ""}
${futaba}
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


// ---------- futaba ----------

async function futabaSection(db) {
  if (!db) return `<h2>futaba</h2>\n<p>未対応です(バインディング DB がありません)。</p>`;
  let boards;
  try {
    boards = await futabaListBoards({ DB: db });
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>futaba</h2>
<p>files / chunks 表がありません。database_id が futaba のデータベースを指していることを確認してから初期化してください。</p>
<form method="post" action="/futaba/init"><button type="submit">futaba の表を作成</button></form>`;
  }
  const sections = [];
  for (const board of boards) {
    const log = await futabaReadLog({ DB: db }, board.bbs);
    const rows = log.slice(0, LIST_LIMIT).map((p) => `<tr>
      <td>${p.no}</td><td>${escapeHtml(p.now)}</td><td>${escapeHtml(p.sub)}</td>
      <td>${escapeHtml(p.name)}</td><td class="msg">${escapeHtml(p.com)}</td>
      <td>${p.ext ? escapeHtml(p.tim + p.ext) : ""}</td>
      <td><form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/delete-posts" onsubmit="return confirm('${p.no} 番を削除しますか？')"><input type="hidden" name="numbers" value="${p.no}"><button type="submit">削除</button></form>
      ${p.ext ? `<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/delete-posts" onsubmit="return confirm('${p.no} 番の画像だけ消しますか？')"><input type="hidden" name="numbers" value="${p.no}"><input type="hidden" name="onlyimg" value="on"><button type="submit">画像だけ</button></form>` : ""}</td>
    </tr>`).join("\n");
    sections.push(`<h3>${escapeHtml(board.title)} (${escapeHtml(board.bbs)})</h3>
<p>記事 ${log.length} 件。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>投稿日</th><th>題名</th><th>投稿者</th><th>コメント</th><th>添付</th><th>操作</th></tr>
${rows}
</table>
<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/rebuild"><button type="submit">静的HTMLを再生成</button></form>
<h4>管理人投稿</h4>
<form method="post" action="/futaba/${encodeURIComponent(board.bbs)}/admin-post">
おなまえ <input type="text" name="name" size="20">
題名 <input type="text" name="sub" size="30">
レス先No. <input type="text" name="resto" size="8"><br>
<textarea name="com" cols="60" rows="4"></textarea><br>
<button type="submit">投稿</button>
</form>`);
  }
  return `<h2>futaba</h2>
${sections.join("\n")}
<h3>板を作成</h3>
<form method="post" action="/futaba/boards">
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

async function routeFutaba(db, request, path, method) {
  const env = { DB: db };
  try {
    if (method === "POST" && path === "/futaba/init") {
      await futabaEnsureSchema(env);
      return redirectWithMessage("futaba の表を作成しました");
    }
    if (method === "POST" && path === "/futaba/boards") {
      const form = await request.formData();
      const r = await futabaRunAdminOp(env, "createBoard", {
        bbs: String(form.get("bbs") ?? ""),
        title: String(form.get("title") ?? ""),
      });
      return redirectWithMessage(`板 ${r.bbs} を作成しました`);
    }
    const m = /^\/futaba\/([^/]+)\/(delete-posts|rebuild|admin-post)$/.exec(path);
    if (method === "POST" && m) {
      const bbs = decodeURIComponent(m[1]);
      if (m[2] === "rebuild") {
        const r = await futabaRunAdminOp(env, "rebuild", { bbs });
        return redirectWithMessage(`静的HTMLを再生成しました(${r.threads}スレッド)`);
      }
      const form = await request.formData();
      if (m[2] === "delete-posts") {
        const r = await futabaRunAdminOp(env, "deletePosts", {
          bbs,
          numbers: parseNumbers(form.get("numbers")),
          onlyimg: form.get("onlyimg") === "on",
        });
        return redirectWithMessage(`削除しました(${r.deleted.join(",")})`);
      }
      const r = await futabaRunAdminOp(env, "adminPost", {
        bbs,
        resto: String(form.get("resto") ?? ""),
        name: String(form.get("name") ?? ""),
        sub: String(form.get("sub") ?? ""),
        com: String(form.get("com") ?? ""),
        email: "",
        pwd: "",
        textonly: true,
        image: null,
        ip: "",
      });
      return redirectWithMessage(`管理人投稿しました(No.${r.no})`);
    }
  } catch (error) {
    if (error instanceof FutabaError) return redirectWithMessage(error.message);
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

  if (path.startsWith("/futaba")) {
    if (!env.DB) return unavailablePage("futaba");
    try {
      return await routeFutaba(env.DB, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("futaba");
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

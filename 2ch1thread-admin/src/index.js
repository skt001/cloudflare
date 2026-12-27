// 2ch1thread-admin: 2ch1threadの管理用 Worker。
//
// 認証は HTTP Basic 認証。ID はメールアドレスっぽい文字列なら何でもよく
// (形の判定は HTML 仕様(WHATWG)の「valid email address」の正規表現で見る)、
// 実質はパスワードのみで認証する。パスワードは ADMIN_PASSWORD シークレットと
// 照合し、未設定なら全て拒否する。ログイン試行は ADMIN_DB の access_log に残す。
// 管理操作は本体の ADMIN.md の手順(SQL)を、そのまま GUI から実行する。

const HTML_TYPE = "text/html; charset=UTF-8";
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const LIST_LIMIT = 100;
const UPLOAD_CHUNK_BYTES = 64 * 1024;
const DOWNLOAD_CHUNKS_PER_QUERY = 64;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 2ch 本体の保存形式(ADMIN.md 参照): タイトル・名前・本文は & < > を
// エスケープした値で DB に書く。表示側はその前提で組み立てるため、
// 生のまま書くと二重にほどけたり、板の HTML に生タグが混ざったりする。
function escapeStored(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatJst(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

// 2ch 本体の formatJst と同じ表示形式(YYYY/MM/DD(曜) HH:MM:SS、JST)。
function formatDateText(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear()).padStart(4, "0")}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}(${WEEKDAYS[d.getUTCDay()]}) ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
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
<p>${escapeHtml(name)} のデータベースに接続できませんでした。wrangler 設定の database_id が対象のデータベースを指していない可能性があります。</p>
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

// 初期化系(影響範囲が全体)のための確認画面。対象の説明と実行ボタンのみを出す。
function confirmPage(heading, description, action) {
  return page(heading, `
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(description)}</p>
<p>この操作は取り消せません。</p>
<form method="post" action="${action}"><button type="submit">実行する</button></form>
<p><a href="/">キャンセルして戻る</a></p>
`);
}

// ---------- 2ch ----------

async function getThreadInfo(db) {
  const thread = await db.prepare("SELECT id, title, created_at, modified_at FROM thread LIMIT 1").first();
  if (!thread) return null;
  const stats = await db.prepare("SELECT COUNT(*) AS count, COALESCE(MAX(no), 0) AS last_no FROM posts").first();
  return { ...thread, count: stats.count, lastNo: stats.last_no };
}

async function listPosts(db) {
  const { results } = await db.prepare(
    "SELECT no, name, mail, date_text, poster_id, message FROM posts ORDER BY no DESC LIMIT ?",
  ).bind(LIST_LIMIT).all();
  return results;
}

async function abonPost(db, no) {
  // ADMIN.md の [template:abon] と同じ書き換え。1 番は対象外(no >= 2 の条件込み)。
  const result = await db.prepare(
    "UPDATE posts SET name = 'あぼーん', mail = '', date_text = 'あぼーん', poster_id = '', message = 'あぼーん' WHERE no >= 2 AND (no = ?)",
  ).bind(no).run();
  if (result.meta.changes === 0) {
    return redirectWithMessage(`${no} 番はあぼーんの対象外か、存在しません`);
  }
  return redirectWithMessage(`${no} 番をあぼーんしました`);
}

async function deletePost(db, no) {
  const post = await db.prepare("SELECT no FROM posts WHERE no = ?").bind(no).first();
  if (!post) return notFound();
  // 物理削除は末尾のみ。途中を消すと欠番になり、番号を持たない dat の行位置と
  // レス番号がずれるため、最大番号でない指定は拒否する(あぼーんの no >= 2 と同じ考え方)。
  // 1 番も対象外(あぼーんと同じ)。1 番ごと消す場合は「1含めて初期化」を使う。
  if (no === 1) {
    return redirectWithMessage("1 番は物理削除できません(消す場合は「1含めて初期化」を使ってください)");
  }
  const [deleted] = await db.batch([
    db.prepare("DELETE FROM posts WHERE no = ? AND no = (SELECT MAX(no) FROM posts)").bind(no),
    db.prepare("DELETE FROM dat_lines WHERE no = ? AND NOT EXISTS (SELECT 1 FROM posts WHERE no = ?)").bind(no, no),
  ]);
  if (deleted.meta.changes === 0) {
    return redirectWithMessage(`${no} 番は末尾ではないか、存在しないため物理削除できません`);
  }
  return redirectWithMessage(`${no} 番を物理削除しました`);
}

async function resetExceptFirstConfirm(db) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM posts WHERE no >= 2").first();
  return confirmPage(
    "2ch 1以外初期化",
    `2 番以降の ${row.c} 件のレスを削除し、スレッドタイトルと 1 番だけを残します。`,
    "/2ch/reset/except-first",
  );
}

async function resetExceptFirst(db) {
  await db.batch([
    db.prepare("DELETE FROM posts WHERE no >= 2"),
    db.prepare("DELETE FROM dat_lines WHERE no >= 2"),
  ]);
  return redirectWithMessage("2 番以降を削除しました");
}

async function resetAllConfirm(db) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM posts").first();
  return confirmPage(
    "2ch 1含めて初期化",
    `全 ${row.c} 件のレスとスレッドを削除し、初期化前の状態に戻します。`,
    "/2ch/reset/all",
  );
}

async function resetAll(db) {
  await db.batch([
    db.prepare("DELETE FROM posts"),
    db.prepare("DELETE FROM dat_lines"),
    db.prepare("DELETE FROM thread"),
  ]);
  return redirectWithMessage("スレッドを初期化しました");
}

// スレッドがないときだけ、init.sql と同じ内容で thread と 1 番を作る。
async function createFirstPost(db, request) {
  const form = await request.formData();
  const title = String(form.get("title") ?? "").trim();
  const message = String(form.get("message") ?? "").trim();
  if (title === "" || message === "") {
    return redirectWithMessage("タイトルと本文を入力してください");
  }
  if (message.length > 4096) {
    return redirectWithMessage("本文が長すぎます(4096 文字まで)");
  }
  const count = await db.prepare("SELECT COUNT(*) AS c FROM posts").first();
  if (count.c > 0) {
    return redirectWithMessage("既にスレッドがあるため、1 番は作れません");
  }
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM thread"),
    db.prepare("INSERT INTO thread (id, title, created_at, modified_at) VALUES (1, ?, ?, ?)").bind(escapeStored(title), now, now),
    db.prepare(
      "INSERT INTO posts (no, name, mail, date_text, poster_id, message, posted_at, source) VALUES (1, '名無しさん', '', ?, 'Admin001', ?, ?, 'web')",
    ).bind(formatDateText(now), escapeStored(message), now),
  ]);
  return redirectWithMessage("スレッドを作成しました");
}

async function dashboard(env, url) {
  const msg = url.searchParams.get("msg");
  const main = await chSection(env.DB);
  const log = await accessLogSection(env.ADMIN_DB);
  return page("2ch1thread-admin", `
<h1>2ch1thread-admin</h1>
${msg ? `<p class="flash">${escapeHtml(msg)}</p>` : ""}
${main}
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
    return `<h2>アクセスログ</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が管理用データベースを指しているか確認してください)。</p>`;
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

async function chSection(db) {
  if (!db) return `<h2>2ch</h2>\n<p>未対応です(バインディング DB がありません)。</p>`;
  let thread, posts;
  try {
    [thread, posts] = await Promise.all([getThreadInfo(db), listPosts(db)]);
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>2ch</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が simple-2ch-db を指しているか確認してください)。</p>`;
  }
  const postRows = posts.map((p) => `<tr>
    <td>${p.no}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.mail)}</td>
    <td>${escapeHtml(p.date_text)}</td><td>${escapeHtml(p.poster_id)}</td>
    <td class="msg">${escapeHtml(p.message)}</td>
    <td>${p.no >= 2 ? `<form method="post" action="/2ch/posts/${p.no}/abon" onsubmit="return confirm('${p.no} 番をあぼーんしますか？')"><button type="submit">あぼーん</button></form> ` : ""}${thread && p.no >= 2 && p.no === thread.lastNo ? `<form method="post" action="/2ch/posts/${p.no}/delete" onsubmit="return confirm('${p.no} 番(末尾)を物理削除しますか？')"><button type="submit">物理削除</button></form>` : ""}</td>
  </tr>`).join("\n");
  if (!thread || thread.count === 0) {
    return `<h2>2ch</h2>
<p>スレッドがありません。最初のレスを作成します。</p>
<form method="post" action="/2ch/first-post">
<p>タイトル <input type="text" name="title" size="60"></p>
<p>本文<br><textarea name="message" rows="4" cols="60"></textarea></p>
<p><button type="submit">1 番を作成</button></p>
</form>`;
  }
  return `<h2>2ch</h2>
<p>スレッド「${escapeHtml(thread.title)}」 レス ${thread.count} 件(最大番号 ${thread.lastNo})。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>名前</th><th>メール</th><th>日付</th><th>ID</th><th>本文</th><th>操作</th></tr>
${postRows}
</table>
<p><form method="get" action="/2ch/reset/except-first"><button type="submit">1以外初期化</button></form>
<form method="get" action="/2ch/reset/all"><button type="submit">1含めて初期化</button></form></p>`;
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

function route2ch(db, request, path, method) {
  const abon = /^\/2ch\/posts\/(\d+)\/abon$/.exec(path);
  if (method === "POST" && abon) return abonPost(db, Number(abon[1]));

  const delPost = /^\/2ch\/posts\/(\d+)\/delete$/.exec(path);
  if (method === "POST" && delPost) return deletePost(db, Number(delPost[1]));

  if (method === "GET" && path === "/2ch/reset/except-first") return resetExceptFirstConfirm(db);
  if (method === "POST" && path === "/2ch/reset/except-first") return resetExceptFirst(db);
  if (method === "GET" && path === "/2ch/reset/all") return resetAllConfirm(db);
  if (method === "POST" && path === "/2ch/reset/all") return resetAll(db);
  if (method === "POST" && path === "/2ch/first-post") return createFirstPost(db, request);

  return notFound();
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  if (method === "GET" && path === "/") return dashboard(env, url);
  if (path.startsWith("/2ch")) {
    if (!env.DB) return unavailablePage("2ch1thread");
    try {
      return await route2ch(env.DB, request, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("2ch1thread");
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

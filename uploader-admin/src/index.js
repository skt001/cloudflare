// uploader-admin: uploaderの管理用 Worker。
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

// ---------- uploader ----------

async function listFiles(db) {
  const { results } = await db.prepare(
    `SELECT id, file_no, name, size, comment, created_at, download_count, status,
       download_password_hash IS NOT NULL AS has_password,
       delete_key_hash IS NOT NULL AS has_delete_key
     FROM files ORDER BY file_no DESC LIMIT ?`,
  ).bind(LIST_LIMIT).all();
  return results;
}

async function uploaderSummary(db) {
  const row = await db.prepare(
    `SELECT COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
       COALESCE(SUM(CASE WHEN status = 'uploading' THEN 1 ELSE 0 END), 0) AS uploading,
       COALESCE(SUM(size), 0) AS bytes
     FROM files`,
  ).first();
  return row;
}

async function forceDownload(db, id) {
  const file = await db.prepare("SELECT * FROM files WHERE id = ?").bind(id).first();
  if (!file || file.status !== "ready") return notFound();
  const chunkCount = Math.ceil(file.size / UPLOAD_CHUNK_BYTES);
  const summary = await db.prepare(
    `SELECT COUNT(*) AS chunk_count, COALESCE(SUM(length(data)), 0) AS total_bytes,
       COALESCE(SUM(CASE WHEN chunk_index < 0 OR chunk_index >= ?
         OR length(data) != MIN(?, ? - chunk_index * ?) THEN 1 ELSE 0 END), 0) AS invalid_chunks
     FROM file_chunks WHERE file_id = ?`,
  ).bind(chunkCount, UPLOAD_CHUNK_BYTES, file.size, UPLOAD_CHUNK_BYTES, id).first();
  if (summary.chunk_count !== chunkCount || summary.total_bytes !== file.size || summary.invalid_chunks !== 0) {
    console.error("Stored file chunks are incomplete:", id);
    return new Response("保存データが不完全なため、ダウンロードできません。\n", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
    });
  }
  let nextIndex = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { results } = await db.prepare(
          `SELECT chunk_index, data FROM file_chunks
           WHERE file_id = ? AND chunk_index >= ? ORDER BY chunk_index LIMIT ?`,
        ).bind(id, nextIndex, DOWNLOAD_CHUNKS_PER_QUERY).all();
        const expected = Math.min(DOWNLOAD_CHUNKS_PER_QUERY, chunkCount - nextIndex);
        if (results.length !== expected) throw new Error("Stored file chunks are incomplete");
        for (const row of results) {
          const bytes = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
          const expectedBytes = Math.min(UPLOAD_CHUNK_BYTES, file.size - nextIndex * UPLOAD_CHUNK_BYTES);
          if (row.chunk_index !== nextIndex || bytes.byteLength !== expectedBytes) {
            throw new Error("Stored file chunks are incomplete");
          }
          controller.enqueue(bytes);
          nextIndex++;
        }
        if (nextIndex === chunkCount) controller.close();
      } catch (error) {
        console.error("Forced download failed:", id, error);
        controller.error(error);
      }
    },
  });
  const fallback = file.name.replace(/[^\x20-\x7e]/g, "_").replaceAll('"', "_");
  // filename* の追加エンコードは uploader 本体の contentDisposition に合わせる
  // (encodeURIComponent が素通しする ' ( ) * も %xx にする)。
  const encoded = encodeURIComponent(file.name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(file.size),
      "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      "Cache-Control": "no-store",
    },
  });
}

async function forceDeleteFile(db, id) {
  const file = await db.prepare("SELECT id FROM files WHERE id = ?").bind(id).first();
  if (!file) return notFound();
  // ADMIN.md の手順どおり files の行だけを消す。file_chunks / file_download_tokens /
  // file_auth_attempts は ON DELETE CASCADE で一緒に消える。
  await db.prepare("DELETE FROM files WHERE id = ?").bind(id).run();
  return redirectWithMessage(`ファイル ${id} を削除しました`);
}

async function resetUploaderConfirm(db) {
  const summary = await uploaderSummary(db);
  return confirmPage(
    "uploader 初期化",
    `全 ${summary.total} 件のファイル(合計 ${summary.bytes} バイト)を削除し、空の状態に戻します。アップロード中の予約も消えます。`,
    "/uploader/reset",
  );
}

async function resetUploader(db) {
  await db.prepare("DELETE FROM files").run();
  return redirectWithMessage("uploader を初期化しました");
}

async function dashboard(env, url) {
  const msg = url.searchParams.get("msg");
  const main = await uploaderSection(env.DB);
  const log = await accessLogSection(env.ADMIN_DB);
  return page("uploader-admin", `
<h1>uploader-admin</h1>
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

async function uploaderSection(db) {
  if (!db) return `<h2>uploader</h2>\n<p>未対応です(バインディング DB がありません)。</p>`;
  let summary, files;
  try {
    [summary, files] = await Promise.all([uploaderSummary(db), listFiles(db)]);
  } catch (error) {
    if (!isDbUnavailable(error)) throw error;
    return `<h2>uploader</h2>\n<p>未対応です(データベースに接続できませんでした。database_id が simple-uploader-db を指しているか確認してください)。</p>`;
  }
  const fileRows = files.map((f) => `<tr>
    <td>${f.file_no}</td><td>${escapeHtml(f.name)}</td><td>${f.size}</td>
    <td>${escapeHtml(f.comment)}</td><td>${formatJst(f.created_at)}</td>
    <td>${f.download_count}</td><td>${f.status}</td>
    <td>${f.has_password ? "あり" : "なし"}</td><td>${f.has_delete_key ? "あり" : "なし"}</td>
    <td>${f.status === "ready" ? `<a href="/uploader/files/${encodeURIComponent(f.id)}/download">強制ダウンロード</a> ` : ""}<form method="post" action="/uploader/files/${encodeURIComponent(f.id)}/delete" onsubmit="return confirm('このファイルを削除しますか？')"><button type="submit">強制削除</button></form></td>
  </tr>`).join("\n");
  return `<h2>uploader</h2>
<p>ファイル ${summary.total} 件(公開 ${summary.ready} / アップロード中 ${summary.uploading})、合計 ${summary.bytes} バイト。最新 ${LIST_LIMIT} 件まで表示します。</p>
<table>
<tr><th>No.</th><th>名前</th><th>サイズ</th><th>コメント</th><th>日時(JST)</th><th>DL</th><th>状態</th><th>PW</th><th>削除キー</th><th>操作</th></tr>
${fileRows}
</table>
<p><form method="get" action="/uploader/reset"><button type="submit">uploader を初期化</button></form></p>`;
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

function routeUploader(db, path, method) {
  const download = /^\/uploader\/files\/([^/]+)\/download$/.exec(path);
  if (method === "GET" && download) return forceDownload(db, decodeURIComponent(download[1]));

  const delFile = /^\/uploader\/files\/([^/]+)\/delete$/.exec(path);
  if (method === "POST" && delFile) return forceDeleteFile(db, decodeURIComponent(delFile[1]));

  if (method === "GET" && path === "/uploader/reset") return resetUploaderConfirm(db);
  if (method === "POST" && path === "/uploader/reset") return resetUploader(db);

  return notFound();
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  if (method === "GET" && path === "/") return dashboard(env, url);
  if (path.startsWith("/uploader")) {
    if (!env.DB) return unavailablePage("uploader");
    try {
      return await routeUploader(env.DB, path, method);
    } catch (error) {
      if (isDbUnavailable(error)) return unavailablePage("uploader");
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

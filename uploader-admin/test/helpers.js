import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";

// node:sqlite を D1 の API(prepare / bind / first / all / run / batch)に見せる薄い層。
// スキーマは各プロジェクトの実際のマイグレーション(test/schema/ 配下にコピー)を使う。
class Statement {
  constructor(sqlite, sql) {
    this.statement = sqlite.prepare(sql);
    this.params = [];
  }
  bind(...params) {
    this.params = params;
    return this;
  }
  async first() {
    return this.statement.get(...this.params) ?? null;
  }
  async all() {
    return { results: this.statement.all(...this.params).map((row) => ({ ...row })) };
  }
  async run() {
    const result = this.statement.run(...this.params);
    return { meta: { changes: Number(result.changes) } };
  }
}

export class FakeD1 {
  constructor(schemaFile) {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    this.sqlite.exec(readFileSync(new URL(`./schema/${schemaFile}`, import.meta.url), "utf8"));
  }
  prepare(sql) {
    return new Statement(this.sqlite, sql);
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  exec(sql) {
    this.sqlite.exec(sql);
  }
}

export const ORIGIN = "https://admin.example.test";

export const TEST_PASSWORD = "test-password";
export const TEST_ID = "tester@example.com";

export function makeEnv() {
  return {
    DB: new FakeD1("uploader.sql"),
    ADMIN_DB: new FakeD1("admin.sql"),
    ADMIN_PASSWORD: TEST_PASSWORD,
  };
}

// 認証なしで呼ぶ(認証まわりのテスト用)。
export async function callRaw(env, path, options = {}) {
  return worker.fetch(new Request(new URL(path, ORIGIN), options), env);
}

// 通常の呼び出しは、テスト用の ID とパスワードで Basic 認証を通す。
export async function call(env, path, options = {}) {
  const headers = new Headers(options.headers);
  if (!headers.has("Authorization")) {
    headers.set("Authorization", "Basic " + Buffer.from(`${TEST_ID}:${TEST_PASSWORD}`).toString("base64"));
  }
  return callRaw(env, path, { ...options, headers });
}

// uploader: パスワード・削除キー付きの公開済みファイル(チャンク2つ)と、
// アップロード中のファイルを1件ずつ用意する。
export const FILE_ID = "12345678-1234-4123-8123-123456789abc";
export const FILE_BYTES = Uint8Array.from({ length: 64 * 1024 + 11 }, (_, i) => i % 256);

export function seedUploader(env) {
  const db = env.DB;
  db.exec(`INSERT INTO files (id, file_no, name, mime_type, size, comment, created_at, download_count, status, download_password_hash, delete_key_hash)
    VALUES ('${FILE_ID}', 1, 'test.txt', 'text/plain', ${FILE_BYTES.length}, 'テストファイル', 1795000000000, 3, 'ready', 'hash-pw', 'hash-dk')`);
  const stmt = db.sqlite.prepare("INSERT INTO file_chunks (file_id, chunk_index, data) VALUES (?, ?, ?)");
  stmt.run(FILE_ID, 0, FILE_BYTES.slice(0, 64 * 1024));
  stmt.run(FILE_ID, 1, FILE_BYTES.slice(64 * 1024));
  db.exec(`INSERT INTO file_download_tokens (token_hash, file_id, expires_at) VALUES ('tok', '${FILE_ID}', 1999999999999)`);
  db.exec(`INSERT INTO files (id, file_no, name, mime_type, size, comment, created_at, status)
    VALUES ('99999999-9999-4999-8999-999999999999', 2, 'wip.bin', 'application/octet-stream', 10, '', 1795000001000, 'uploading')`);
}


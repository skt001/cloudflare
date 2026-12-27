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
    DB: new FakeD1("futaba.sql"),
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


import assert from "node:assert/strict";
import test from "node:test";
import { call, callRaw, makeEnv, seed2ch } from "./helpers.js";

function seededEnv() {
  const env = makeEnv();
  seed2ch(env);
  return env;
}

test("認証: 資格情報なしは401、ADMIN_PASSWORD未設定は503", async () => {
  assert.equal((await callRaw(seededEnv(), "/")).status, 401);
  const env = seededEnv();
  delete env.ADMIN_PASSWORD;
  assert.equal((await call(env, "/")).status, 503);
});

test("ダッシュボード: スレッドとレスが表示される", async () => {
  const response = await call(seededEnv(), "/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("テストスレ"));
  assert.ok(html.includes("消したいレス"));
});

test("あぼーん: 2番が書き換わり、1番は対象外", async () => {
  const env = seededEnv();
  await call(env, "/2ch/posts/2/abon", { method: "POST" });
  await call(env, "/2ch/posts/1/abon", { method: "POST" });
  const rows = env.DB.sqlite.prepare("SELECT no, message FROM posts ORDER BY no").all();
  assert.equal(rows[0].message, "最初のレス");
  assert.equal(rows[1].message, "あぼーん");
});

test("物理削除: 末尾だけ消え、途中は拒否される", async () => {
  const env = seededEnv();
  await call(env, "/2ch/posts/2/delete", { method: "POST" });
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM posts").get().c, 3);
  await call(env, "/2ch/posts/3/delete", { method: "POST" });
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM posts").get().c, 2);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM dat_lines").get().c, 2);
});

test("1以外初期化: 1番だけ残る", async () => {
  const env = seededEnv();
  await call(env, "/2ch/reset/except-first", { method: "POST" });
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM posts").get().c, 1);
});

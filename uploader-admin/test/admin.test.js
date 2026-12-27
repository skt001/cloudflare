import assert from "node:assert/strict";
import test from "node:test";
import { FILE_BYTES, FILE_ID, call, callRaw, makeEnv, seedUploader } from "./helpers.js";

function seededEnv() {
  const env = makeEnv();
  seedUploader(env);
  return env;
}

test("認証: 資格情報なしは401、ADMIN_PASSWORD未設定は503", async () => {
  assert.equal((await callRaw(seededEnv(), "/")).status, 401);
  const env = seededEnv();
  delete env.ADMIN_PASSWORD;
  assert.equal((await call(env, "/")).status, 503);
});

test("ダッシュボード: ファイルが表示される", async () => {
  const response = await call(seededEnv(), "/");
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes("test.txt"));
});

test("強制ダウンロード: チャンクを結合して返す", async () => {
  const response = await call(seededEnv(), `/uploader/files/${FILE_ID}/download`);
  assert.equal(response.status, 200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(bytes, FILE_BYTES);
});

test("強制削除: filesの行とカスケード対象が消える", async () => {
  const env = seededEnv();
  const response = await call(env, `/uploader/files/${FILE_ID}/delete`, { method: "POST" });
  assert.equal(response.status, 303);
  const row = env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM files WHERE id = ?").get(FILE_ID);
  assert.equal(row.c, 0);
  const chunks = env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM file_chunks WHERE file_id = ?").get(FILE_ID);
  assert.equal(chunks.c, 0);
});

test("初期化: 実行すると全件消える", async () => {
  const env = seededEnv();
  const response = await call(env, "/uploader/reset", { method: "POST" });
  assert.equal(response.status, 303);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS c FROM files").get().c, 0);
});

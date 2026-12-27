import assert from "node:assert/strict";
import test from "node:test";
import { call, callRaw, makeEnv } from "./helpers.js";
import { opPost } from "../src/futaba/board-core.js";

function form(fields) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

async function seededBoard(env) {
  const created = await call(env, "/futaba/boards", form({ bbs: "img", title: "画像掲示板" }));
  assert.equal(created.status, 303);
  const thread = await opPost(
    { DB: env.DB },
    {
      bbs: "img", resto: "", name: "", email: "", sub: "最初のスレ",
      com: "本文", pwd: "delkey", image: { bytes: new Uint8Array(PNG_1X1), name: "a.png" },
      ip: "1.2.3.4",
    },
    { recent: [] },
  );
  return thread.no;
}

test("futaba: 板を作成してダッシュボードに記事が出る", async () => {
  const env = makeEnv();
  await seededBoard(env);
  const response = await call(env, "/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("画像掲示板 (img)"));
  assert.ok(html.includes("最初のスレ"));
});

test("futaba: 記事削除で img.log から消える", async () => {
  const env = makeEnv();
  const no = await seededBoard(env);
  const response = await call(env, "/futaba/img/delete-posts", form({ numbers: String(no) }));
  assert.equal(response.status, 303);
  const rows = env.DB.sqlite
    .prepare("SELECT path FROM files WHERE path LIKE 'img/src/%'")
    .all();
  assert.equal(rows.length, 0);
});

test("futaba: 管理人投稿はタグが使える", async () => {
  const env = makeEnv();
  await seededBoard(env);
  const response = await call(env, "/futaba/img/admin-post",
    form({ name: "管理人", sub: "お知らせ", com: "<b>重要</b>", resto: "" }));
  assert.equal(response.status, 303);
  const row = env.DB.sqlite
    .prepare("SELECT data FROM chunks WHERE path = 'img/img.log'")
    .get();
  assert.ok(Buffer.from(row.data).toString().includes("<b>重要</b>"));
});

test("futaba: 認証なしでは触れない", async () => {
  const env = makeEnv();
  const response = await callRaw(env, "/futaba/boards", form({ bbs: "x", title: "y" }));
  assert.equal(response.status, 401);
});

test("認証: ADMIN_PASSWORD 未設定なら 503 で全て拒否", async () => {
  const env = makeEnv();
  delete env.ADMIN_PASSWORD;
  const response = await call(env, "/");
  assert.equal(response.status, 503);
});

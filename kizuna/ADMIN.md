# 運用ガイド

本体に管理画面と管理用エンドポイントはありません。管理は
[kizuna-admin](../kizuna-admin/) か、D1 に SQL を
直接実行して行います。ここでは生SQLでの運用を書きます。認証は
Cloudflare アカウントと Wrangler のログインに任せ、本体側に管理者用の
認証を持たせないためです。

## データの持ち方

板はファイル一式として `files` / `chunks` 表に入っています。

- `files(path, size, updated_at, version)`: ファイル一覧。
  path は `<板>/subject.txt`, `<板>/dat/<key>.dat`,
  `<板>/kako/<4桁>/<5桁>/<key>.dat`, `<板>/bbs.html`,
  `<板>/thread.html`, `<板>/bbs.css`, `<板>/thread.css`,
  `<板>/setting.json`
- `chunks(path, idx, data)`: 中身。256KB ごとに分割
- `dat` と `subject.txt` の中身は Shift_JIS のバイト列です

板が存在するかどうかは `<板>/setting.json` の有無で判定します。
板を作ることは、このファイル一式を入れることです。

## 実行方法

```sh
npx wrangler d1 execute kizuna --remote --command "SELECT path, size FROM files ORDER BY path"
```

SQL の実行時は必ず `--remote` (本番) か `--local` (開発) を付けて
対象を明示してください。変更前に同じ `WHERE` の `SELECT` で対象を
確認し、`WHERE` のない `DELETE`・`UPDATE` は書かないでください。

## 状況の確認

```sql
SELECT path, size, datetime(updated_at / 1000, 'unixepoch') AS updated_utc
FROM files ORDER BY path;
```

## ファイルの削除

`chunks` を先に消してから `files` を消します。

```sql
DELETE FROM chunks WHERE path = '<板>/dat/<key>.dat';
DELETE FROM files WHERE path = '<板>/dat/<key>.dat';
```

スレッドを消すときは `subject.txt` 側の行も直す必要があります。
中身が Shift_JIS なので、生SQLでの編集は向きません。
`subject.txt` は dat 一覧から作り直せる派生データです。

## バックアップと復旧

```sh
npx wrangler d1 export kizuna --remote --output ./backup.sql
```

D1 の Time Travel で過去の時点に戻す方法もあります。

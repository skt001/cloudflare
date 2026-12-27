# 運用ガイド

本体に管理画面と管理用エンドポイントはありません。管理は
futaba-admin か、D1 に SQL を直接実行して行います。
ここでは生SQLでの運用を書きます。認証は Cloudflare アカウントと
Wrangler のログインに任せ、本体側に管理者用の認証を持たせないためです。

## データの持ち方

板はファイル一式として `files` / `chunks` 表に入っています。

- `files(path, size, updated_at, version)`: ファイル一覧。
  path は `<板>/img.log`, `<板>/tree.log`, `<板>/src/<tim>.<ext>`,
  `<板>/thumb/<tim>s.jpg`, `<板>/futaba.htm`, `<板>/<page>.htm`,
  `<板>/setting.json`
- `chunks(path, idx, data)`: 中身。256KB ごとに分割
- `img.log` は元の項目順のカンマ区切りで、新しい記事が先頭です。
  項目は no,now,name,email,sub,com,url,host,pwd,ext,w,h,tim,chk です
- `tree.log` は1行1スレッドで、スレ主の番号にレス番号が続きます

板が存在するかどうかは `<板>/setting.json` の有無で判定します。

## 実行方法

```sh
npx wrangler d1 execute futaba --remote --command "SELECT path, size FROM files ORDER BY path"
```

SQL の実行時は必ず `--remote` (本番) か `--local` (開発) を付けて
対象を明示してください。変更前に同じ `WHERE` の `SELECT` で対象を
確認し、`WHERE` のない `DELETE`・`UPDATE` は書かないでください。

静的HTML (`futaba.htm` など) は派生データです。img.log や tree.log を
直接直した場合は、futaba-admin の再生成か、次の投稿で作り直されます。

## バックアップと復旧

```sh
npx wrangler d1 export futaba --remote --output ./backup.sql
```

D1 の Time Travel で過去の時点に戻す方法もあります。

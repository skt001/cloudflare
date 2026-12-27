# kizuna
絆板をCloudflare Workerに勝手に移植しました。管理機能は別のWorkerに切り出しています。

2ch互換掲示板スクリプト「絆板」(Ver0.11) の Cloudflare Worker 版です。
専用ブラウザ向けの旧来口に加えて、JSON API と MCP を持ちます。
本体は読み取りと投稿のみで、管理画面・管理エンドポイント・secret は
ありません。管理は [kizuna-admin](../kizuna-admin/)
か、D1 への生SQL (ADMIN.md) で行います。

## 形

- 板はファイル一式として持つ: `subject.txt`, `dat/<key>.dat`,
  `kako/<4桁>/<5桁>/<key>.dat`, `bbs.html`, `thread.html`,
  `bbs.css`, `thread.css`, `setting.json` (元の setting.php 相当)
- 物理層は D1 の `files` / `chunks` 表 (256KB チャンク)
- `dat` と `subject.txt` は Shift_JIS のバイト列のまま保存し、
  専ブラへそのまま配信する。変換は境界だけ:
  読むとき TextDecoder、書くとき @portable/charset (vendored、
  src/vendor/charset/README.md 参照)
- 書き込みは板ごとの Durable Object で直列化する
- 口は三つ: 旧来口 (`/<bbs>/subject.txt`, `/<bbs>/dat/<key>.dat`,
  `/test/read.cgi/<bbs>/<key>/`, `POST /test/bbs.cgi`)、
  JSON API (`/api/v1/...`)、MCP (`POST /mcp`, tools のみ、stateless)

## API

読み取りと投稿のみ。AIエージェント向けの詳しい使い方は
[docs/ai-guide.md](docs/ai-guide.md) にあります。

- `GET /api/v1/boards`
- `GET|POST /api/v1/boards/<bbs>/threads`
- `GET /api/v1/boards/<bbs>/threads/<key>`
- `POST /api/v1/boards/<bbs>/threads/<key>/posts`
- `GET /api/v1/boards/<bbs>/search?q=...`
- `GET /api/v1/boards/<bbs>/kako`
- `GET /api/v1/files?prefix=...`, `GET /api/v1/files/<path>`
- `GET /api/v1/openapi.json`, `GET /api/v1/health`

MCP tools: list_boards, list_threads, read_thread, search_posts,
create_thread, reply, list_files。

## セットアップ

Node.js、npm、Cloudflare アカウントが必要です。

```sh
npm install
cp wrangler.example.toml wrangler.toml
npx wrangler login
npx wrangler d1 create kizuna   # 出力された database_id を wrangler.toml に書く
npx wrangler deploy
```

secret はありません。板の作成は kizuna-admin から行ってください。
表 (files / chunks) は初回アクセス時に自動で作られます。

ローカルで動かす場合:

```sh
npm run dev     # wrangler dev --local
npm test        # ローカル起動して一連の動作を検証
```

## 元との違い

- トリップは DES crypt ではなく SHA-256 由来。同一性は引き継がれない
- sage でスレッドが上がらない (元は常に上がっていた)
- Shift_JIS に無い文字 (絵文字など) は数値文字参照で dat に入る
- テンプレートは UTF-8、フォームは JS なしでも出る、jQuery 廃止
- 名前欄とメール欄パスワードによる管理コマンドは廃止
- 投稿のたびに dat 全体を書き直す (上限 1000 レス想定の割り切り)
- 検索は dat 全走査
- 荒らし対策は罠項目と文字数上限程度。認証も投稿間隔制限もない

## 謝辞

- [絆板](http://age.s22.xrea.com/kizuna/readme.html):
  元の2ch互換掲示板スクリプト。仕様とテンプレート、CSSはこれを基にしています。
  作者が著作権を放棄して公開してくださったおかげで移植できました
- [@portable/charset](https://github.com/portablejs/portable):
  Shift_JISへのエンコードに使っています。datをShift_JISのまま配信できるのは
  このライブラリのおかげです

## ライセンス

MIT License。元の絆板は作者が著作権を放棄しています。
テンプレートと CSS は元のものを基にしています。

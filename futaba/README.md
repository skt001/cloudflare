# futaba

ふたば☆ちゃんねるをCloudflare Workerに勝手に移植しました。管理機能は別のWorkerに切り出しています。

旧来の画面と投稿口に加えて、JSON API と MCP を持ちます。
本体は読み取り、投稿、削除キーによる削除のみで、管理画面・
管理エンドポイント・secret はありません。管理は futaba-admin か、
D1 への生SQL (ADMIN.md) で行います。

## 形

- 板はファイル一式として持つ: `img.log`, `tree.log`,
  `src/<tim>.<ext>`, `thumb/<tim>s.jpg`, `futaba.htm`, `<page>.htm`,
  `setting.json` (元の定数定義相当)
- 物理層は D1 の `files` / `chunks` 表 (256KB チャンク)
- 静的HTMLキャッシュは元の通り、投稿のたびに再生成する
- 書き込みは板ごとの Durable Object で直列化し、連続投稿規制もそこで行う
- 口は三つ: 旧来口 (`/<bbs>/`, `/<bbs>/futaba.php?res=<no>`,
  `POST /<bbs>/futaba.php`)、JSON API (`/api/v1/...`)、
  MCP (`POST /mcp`, tools のみ、stateless)

## API

読み取り、投稿、削除キー削除のみ。AIエージェント向けの詳しい使い方は
[docs/ai-guide.md](docs/ai-guide.md) にあります。

- `GET /api/v1/boards`
- `GET|POST /api/v1/boards/<bbs>/threads`
- `GET /api/v1/boards/<bbs>/threads/<no>`
- `POST /api/v1/boards/<bbs>/threads/<no>/posts`
- `GET /api/v1/boards/<bbs>/search?q=...`
- `POST /api/v1/boards/<bbs>/delete`
- `GET /api/v1/files?prefix=...`, `GET /api/v1/files/<path>`
- `GET /api/v1/openapi.json`, `GET /api/v1/health`

MCP tools: list_boards, list_threads, read_thread, search_posts,
create_thread, reply, delete_post, list_files。

## セットアップ

Node.js、npm、Cloudflare アカウントが必要です。

```sh
npm install
cp wrangler.example.toml wrangler.toml
npx wrangler login
npx wrangler d1 create futaba   # 出力された database_id を wrangler.toml に書く
npx wrangler deploy
```

secret はありません。板の作成は futaba-admin から行ってください。
表 (files / chunks) は初回アクセス時に自動で作られます。

ローカルで動かす場合:

```sh
npm run dev     # wrangler dev --local
npm test        # ローカル起動して一連の動作を検証
```

## 元との違い

- 文字コードは UTF-8 (元は Shift_JIS)。img.log の項目順は元のまま
- トリップは DES crypt ではなく SHA-256 由来。同一性は引き継がれない
- サムネイルは GD ではなく Images binding で投稿時に生成する。
  binding が無い、または生成に失敗した場合は縮小表示に落とす
- 添付は GIF, JPG, PNG のみ (SWF, PSD, BMP は廃止)
- proxyチェックとホスト名取得は廃止。投稿者のIPは保存しない
- 管理パスワードによる管理モードと管理人投稿は本体から削除し、
  futaba-admin へ移した
- 画像の同一性チェックは MD5 ではなく SHA-256

## 謝辞

- [futaba.php](https://www.2chan.net/script/):
  ふたば☆ちゃんねるで使われている画像掲示板スクリプト。
  仕様と画面はこれを基にしています
- [レッツPHP!](http://php.s3.to/):
  futaba.php の元になった gazou.php の配布元です

## ライセンス

MIT License。futaba.php は改造、再配布自由として配布されています。

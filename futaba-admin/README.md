# futaba-admin

futabaの管理画面です。認証は必要に応じて強化して使用してください。

futaba のための GUI 管理 Worker です。
futaba 本体には管理画面を持たせず、この Worker に集約します。

## 認証について

HTTP Basic 認証をかけています。

- ID: メールアドレスっぽい文字列なら何でも構いません(形の判定は
  HTML 仕様(WHATWG)の「valid email address」の正規表現で確認します)。
  許可リストはありません
- パスワード: デプロイ時に `wrangler secret put ADMIN_PASSWORD` で設定した
  ものと照合します。**実質はパスワードのみの認証です。** ID は、誰が入ったかを
  ログに残すための名乗りとして扱います
- シークレットが未設定の場合、この Worker は全てのリクエストを 503 で拒否します
- ログイン試行(資格情報を持ったリクエスト)は admin 専用の D1 の
  `access_log` に記録され、ダッシュボードで最新100件を見られます
- Basic 認証のため、ログアウトはできません。総当たりへのレート制限もありません
  (失敗は全件ログに残ります)。長いパスワードを使うか、Cloudflare Access
  などを前段に置いてください

## 特徴

- 板の作成: ファイル一式(img.log / tree.log / 静的HTML / setting.json)を投入します
- 記事削除: 画像ごと消します。画像だけ消すこともできます
- 静的HTMLの再生成: img.log と tree.log から作り直します
- 管理人投稿: タグが使える投稿です
- アクセスログ: ログイン試行の記録(日時・ID・成功/失敗・IP・パス・User-Agent)

板の論理は futaba 本体の board-core.js のコピー(src/futaba/)を使います。
本体側を変えたら futaba リポジトリの scripts/sync-admin.mjs で
再コピーしてください。管理操作は D1 へ直接書くため、投稿と同時実行すると
競合し得ます。板が静かなときに実行してください。

## セットアップ

前提: futaba がデプロイ済みで、D1 データベース `futaba` が存在すること。
Node.js、npm、Cloudflare アカウントが必要です。

```sh
npm install
npx wrangler login
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create futaba-admin-db
npx wrangler d1 execute futaba-admin-db --remote --file ./admin-db.sql
npx wrangler d1 list   # futaba 本体の database_id を確認する
```

`wrangler.jsonc` の `d1_databases` の `database_id` を2か所とも
実際の id に置き換えます。DB は futaba 本体と同じデータベースです。

最後に、パスワードのシークレットを設定してデプロイします。

```sh
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

futaba の files / chunks 表がまだ無い場合は、ダッシュボードに
初期化ボタンが出ます。database_id が正しいことを確認してから
実行してください。

## テスト

```sh
npm test
```

## 謝辞

- [futaba.php](https://www.2chan.net/script/):
  ふたば☆ちゃんねるで使われている画像掲示板スクリプト
- [レッツPHP!](http://php.s3.to/):
  futaba.php の元になった gazou.php の配布元です

## ライセンス

MIT License

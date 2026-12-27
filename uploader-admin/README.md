# uploader-admin
uploaderの管理画面です。認証は必要に応じて強化して使用してください。

[uploader](../uploader/) のための GUI 管理 Worker です。
uploader 本体には管理画面を持たせず、この Worker に集約します。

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

- ファイル一覧: 最新100件を、サイズ・コメント・ダウンロード数・状態・
  パスワードと削除キーの有無とともに表示します
- 強制ダウンロード: パスワードや削除キーを知らなくても、保存データを
  そのまま取り出せます
- 強制削除: files の行を消します。チャンクやトークンは
  ON DELETE CASCADE で一緒に消えます
- 初期化: 全ファイルを削除し、空の状態に戻します(確認画面あり)

## セットアップ

1. 管理用データベースを作り、`admin-db.sql` を適用します
   (`wrangler d1 create uploader-admin-db` の後、
   `wrangler d1 execute uploader-admin-db --remote --file admin-db.sql`)
2. `wrangler.example.jsonc` を `wrangler.jsonc` にコピーし、DB には
   uploader 本体と同じデータベース、ADMIN_DB には管理用データベースの
   database_id を書きます
3. `wrangler secret put ADMIN_PASSWORD` でパスワードを設定します
4. `wrangler deploy` します

## 開発

`npm test` で、認証・一覧・強制ダウンロード・強制削除・初期化を
node:sqlite 上の D1 代替で検証します。

# 2ch1thread-admin
2ch1threadの管理画面です。認証は必要に応じて強化して使用してください。

[2ch1thread](../2ch1thread/) のための GUI 管理 Worker です。
2ch1thread 本体には管理画面を持たせず、この Worker に集約します。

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

- レス一覧: 最新100件を、名前・メール・日付・ID・本文とともに表示します
- あぼーん: レスをあぼーんに書き換えます(1 番は対象外)
- 物理削除: 末尾のレスだけ、posts と dat_lines の両方から消します。
  途中を消すと dat の行位置とレス番号がずれるためです
- 初期化: 「1以外」と「1含めて」の2通りがあります(確認画面あり)
- 1番作成: スレッドがないときに、タイトルと本文から最初のレスを作ります

## セットアップ

1. 管理用データベースを作り、`admin-db.sql` を適用します
   (`wrangler d1 create 2ch1thread-admin-db` の後、
   `wrangler d1 execute 2ch1thread-admin-db --remote --file admin-db.sql`)
2. `wrangler.example.jsonc` を `wrangler.jsonc` にコピーし、DB には
   2ch1thread 本体と同じデータベース、ADMIN_DB には管理用データベースの
   database_id を書きます
3. `wrangler secret put ADMIN_PASSWORD` でパスワードを設定します
4. `wrangler deploy` します

## 開発

`npm test` で、認証・一覧・あぼーん・物理削除・初期化を
node:sqlite 上の D1 代替で検証します。

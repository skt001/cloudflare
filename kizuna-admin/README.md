# kizuna-admin
kizunaの管理画面です。認証は必要に応じて強化して使用してください。

[kizuna](../kizuna/) のための GUI 管理 Worker です。
kizuna 本体には管理画面を持たせず、この Worker に集約します。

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

- 板の作成: ファイル一式(subject.txt / テンプレート / CSS / setting.json)を投入します
- レス削除: dat の該当行をあぼーんに書き換えます(1 番は対象外)。
  番号は `5,10-12` の形で指定します
- 倉庫: スレッドを kako へ移し、subject.txt から外します
- スレッド削除: dat と subject.txt の行を消します
- subject.txt 復帰: dat 一覧から作り直します
- 取り込み: https の dat を取り込みます(1 番のみも可)
- アクセスログ: ログイン試行の記録(日時・ID・成功/失敗・IP・パス・User-Agent)

板の論理は kizuna 本体の board-core.js のコピー(src/kizuna/)を使います。
本体側を変えたら kizuna リポジトリの scripts/sync-admin.mjs で
再コピーしてください。管理操作は D1 へ直接書くため、投稿と同時実行すると
競合し得ます。板が静かなときに実行してください。

## セットアップ

前提: kizuna がデプロイ済みで、D1 データベース `kizuna` が存在すること。
Node.js、npm、Cloudflare アカウントが必要です。

```sh
npm install
npx wrangler login
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create kizuna-admin-db
npx wrangler d1 execute kizuna-admin-db --remote --file ./admin-db.sql
npx wrangler d1 list   # kizuna 本体の database_id を確認する
```

`wrangler.jsonc` の `d1_databases` の `database_id` を2か所とも
実際の id に置き換えます。DB は kizuna 本体と同じデータベースです。

最後に、パスワードのシークレットを設定してデプロイします。

```sh
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

kizuna の files / chunks 表がまだ無い場合は、ダッシュボードに
初期化ボタンが出ます。database_id が正しいことを確認してから
実行してください。

## テスト

```sh
npm test
```

## 謝辞

- [絆板](http://age.s22.xrea.com/kizuna/readme.html):
  元の2ch互換掲示板スクリプト。仕様とテンプレート、CSSはこれを基にしています。
  作者が著作権を放棄して公開してくださったおかげで移植できました
- [@portable/charset](https://github.com/portablejs/portable):
  Shift_JISへのエンコードに使っています。datをShift_JISのまま配信できるのは
  このライブラリのおかげです

## ライセンス

MIT License

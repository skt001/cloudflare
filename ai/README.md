# cloudflare-simple-ai

Cloudflare Workers AI のモデルを、OpenAI Chat Completions 風の API から呼び出す中継 Worker と、動作確認用の単発質問テストページです。

> **公開時の注意:** APIキーはメールアドレス形式を確認するだけで、利用者の認証ではありません。
> URL を知っていれば誰でも推論を実行でき、利用枠の消費や課金につながります。
> 外部公開前にアクセス制限と Cloudflare の料金・利用条件を確認してください。

## 特徴

Worker 自体はモデル一覧を持たず、呼び出し側または単発質問テストページでモデルを指定します。

- Worker（`src/index.js`）にはモデル名が一切ない。呼び出し側がモデル名と命令（messages）を一緒に送り、Worker は AI バインディング `env.AI.run(model, …)` へそのまま渡す。
- Cloudflare への APIキー・トークンは使わない（認証は AI バインディング自体が行う）。
- AI Gateway は使わない。
- `@cf/` で始まる Workers AI のモデル名だけを受け付ける。これは形式チェックであり、無料利用やモデルの利用可能性を保証しない。
- モデル名の追加・変更は単発質問テストページ（`public/index.html`）の編集だけで済み、Worker に触る必要はない。

## 前提

- Node.js 22.18 以降（検証環境は Node 24）。
- Cloudflare アカウントと、利用するモデルに必要なプラン・支払い設定。
- `cf` 本体はプロジェクトの devDependencies に入っているので、グローバル導入は不要。コマンドはすべて `npx cf …` で実行する。
- `cf` と Vite プラグインはリリース候補版を使用している。設定やコマンドは今後変更される可能性がある。

## 導入手順

### 1. 依存を入れる

```sh
npm ci
```

`package-lock.json` に記録された cf 1.0.0-rc.6 / @cloudflare/vite-plugin 2.0.0-rc.5 / vite 8.4.0 の組み合わせをインストールする。`package.json` は範囲指定なので、lockfile を更新する場合は互換性を確認する。

### 2. cf にログインする

```sh
npx cf auth login
```

ブラウザが開くので、対象アカウントで許可する。

### 3. 構成を検証する（デプロイなし）

```sh
npx cf build
```

成功すると `.cloudflare/output/` に生成物が出る。確認ポイント:

- `.cloudflare/output/v1/workers/default/worker.config.json` に `"name":"ai"` と AI バインディング（`"env":{"AI":{"type":"ai"}}`）があること。
- モデル名（`@cf/…`）は `assets/index.html` 側にだけあり、Worker の `bundle/index.js` には含まれていないこと。

### 4. ユニットテスト

```sh
npm test
```

AI バインディングをモックにしたローカルテスト。ネットワークもログインも不要。

### 5. デプロイする

```sh
npx cf deploy
```

デプロイ先は `cloudflare.config.ts` の Worker 名 `ai`。Worker 自体には秘密情報の設定は不要だが、利用者を制限する認証もない。公開範囲と料金への影響を確認してからデプロイする。

### 6. 動作確認

デプロイ時に表示される Worker の URL をブラウザーで開くと単発質問テストページが出る。APIキーの欄にメールアドレス形式の文字列（例: `user@example.com`）を入れ、利用可能なモデルを選んで送信する。この文字列は認証情報ではない。

curl では:

```sh
curl -X POST https://example.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer user@example.com" \
  -d '{"model":"@cf/meta/llama-3.3-70b-instruct-fp8-fast","messages":[{"role":"user","content":"こんにちは"}]}'
```

応答は OpenAI 形式で返る（`choices[0].message.content` が本文）。

## 日常の使い方

### モデルを追加・変更する

`public/index.html` の `<select id="modelSelect">` の `<option>` を編集し、再デプロイする。Worker 側の変更は不要。

### 単発質問テストページ（おまけ・動作テスト用）

本体は API で、単発質問テストページは動作テスト用のおまけという位置づけ。

- 文脈は textarea の中身そのもの。送信時は、hidden の指示文＋textarea のログ全文を user メッセージ1件にまとめて API へ投げ、返事が返ると JavaScript が `[時刻] <名前> …` の行に整えて textarea へ追記する。AI 側の名前はモデル名から作る（2個目のスラッシュの後ろ、最初のハイフンの前。例: `@cf/google/gemma-4-26b-a4b-it` なら `gemma`）。textarea を手で編集すれば文脈を編集できる。
- モデル名の出どころは「モデル名（直接入力）」のテキストボックスだけ。ドロップダウンで選ぶと、その文字列がテキストボックスに表示される（初期表示も既定の選択肢が入っている）。テキストボックスを書き換えれば、そのままその名前で送る。
- APIキー欄に入れた文字列の `@` より前が、自分の発言のニックになる。
- ページを再読み込みするとログは消える。接続先 URL は画面に出ない（hidden）。APIキーの説明文も画面には置いていない。

### API 仕様（OpenAI 互換）

外部アプリから呼び出せるよう、OpenAI の Chat Completions に似た形式を使用する。接続の3点セットは、エンドポイント `https://<あなたのWorkerのURL>/v1`、APIキー（メールアドレス形式の文字列）、モデル名（`@cf/…`）。全機能の互換性を保証するものではない。

- `POST /v1/chat/completions` — 本体。
- `GET /v1/models` — `{"object":"list","data":[]}` を返す。Worker はモデル名を持たないので一覧は空（モデル名はクライアント側で指定する前提）。
- `GET /` — 単発質問テストページ（静的アセット、Worker を経由しない）。Worker が直接受ける `GET /` はサービスの説明 JSON。
- **ストリーミング（`stream: true`）には未対応。** 指定すると 400 になる。応答は完成した全文が一括で返る。
- CORS は全許可なので、他の静的サイトやプログラムからも呼べる。
- `finish_reason` は Workers AI が返した終了理由を引き継ぎ、返されなかった場合は `null` になる。モデルが本文を返さなかった場合、API の本文は空文字列になる。単発質問テストページでは空の応答をエラーとして表示し、`length` の場合は途中終了も通知する。使用量が返されない場合は `usage` の該当値が 0 になる。

リクエスト:

```json
{
  "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "こんにちは" }
  ],
  "max_tokens": 1024
}
```

- `max_tokens`（または `max_completion_tokens`）は任意。既定 4096、指定した正の整数をそのまま渡す。`temperature` は 0〜2 の数値だけを渡し、それ以外は渡さない。
- APIキーは `Authorization: Bearer <キー>` または `x-api-key` ヘッダーで送る。
- CORS は全許可なので、他の静的サイトやプログラムからも呼べる。

応答は OpenAI 形式:

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "created": 0,
  "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

エラーも OpenAI 形式 `{"error":{"message","type","code"}}`:

| 状態 | type / code | 意味 |
|---|---|---|
| 400 | `invalid_request_error` | リクエスト不正（モデル名の形式違反、stream 指定を含む） |
| 401 | `authentication_error` / `unauthorized` | APIキーがない、またはメールアドレスっぽくない |
| 404 | `invalid_request_error` / `not_found` | パス違い |
| 415 | `invalid_request_error` / `unsupported_media_type` | Content-Type が application/json でない |
| 429 | `rate_limit_error` / `rate_limited` | 同一 IP＋キーで 60 秒に 30 回超 |
| 502 | `api_error` / `ai_error` | Workers AI 側のエラー（Neuron 切れ等） |

## APIキー（偽認証）について

APIキーはメールアドレスの形をした文字列なら何でもよく、許可リストも照合するシークレットもない。呼び出し側の名乗りとして扱う。形の判定には、HTML 仕様（WHATWG）が定義する「valid email address」の正規表現（ブラウザの `<input type=email>` が使うもの）を使っている。RFC 5322 の簡略版で、ドメインにドットは不要だが、ラベルのハイフンの位置などは正しく弾く。OpenAI 式クライアントは APIキーが空だと送れないため、その受け皿として用意している。**実質的な認証ではない**点に注意。

## セキュリティと制限

- レート制限: 同一 IP＋APIキーで 60 秒に 30 回まで。Worker 内メモリの簡易実装のため、isolate をまたぐと概算になる（無料枠の浪費を鈍らせる用途）。
- サイズ制限は、自作の掲示板（cloudflare-simple-2ch）の1レスの形式に合わせてある。APIキーは 64 文字まで（メール欄相当）、messages の合計は 4,096 文字まで（本文相当）。本文のバイト数と messages の件数には上限を設けていない（実効的な上限はモデルの文脈窓と無料枠）。
- 応答に `Cache-Control: no-store` と `X-Content-Type-Options: nosniff` を付ける。
- 偽認証のため、URL を知れば誰でもアカウントの利用枠を消費できる。レート制限は悪用を防ぐ仕組みではない。

## 無料枠について

- Workers AI にはアカウント共通で1日 10,000 Neuron の無料枠がある（UTC 0時リセット）。モデルごとに消費量は異なる。
- **`@cf/` は無料モデルを意味しない。** 一部のモデルは有料プランまたは支払い設定が必要で、有料プランでは無料枠超過分が課金される。選択肢に含まれる DeepSeek モデルも、無料プランでは利用できない。
- AI バインディングが利用枠超過などでエラーを返した場合、この Worker は 502 `ai_error` を返す。料金・対象モデル・制限は変わり得るため、[Workers AI の料金](https://developers.cloudflare.com/workers-ai/platform/pricing/)と[制限](https://developers.cloudflare.com/workers-ai/platform/limits/)を確認する。

## ファイル構成

| ファイル | 役割 |
|---|---|
| `src/index.js` | Worker 本体（中継、検証、レート制限） |
| `cloudflare.config.ts` | cf の設定。Worker 名 `ai` と AI バインディングを宣言 |
| `vite.config.ts` | cf が使う Vite 構成。`public/` が静的アセットになる |
| `public/index.html` | 単発質問テストページ。モデル名の一覧はここだけにある |
| `package.json` / `package-lock.json` | 依存関係と scripts（`dev` / `build` / `deploy` / `test`） |
| `test/run_tests.mjs` | モックによるローカルテスト |

## 検証

- モックテストで OpenAI 形式の応答、終了理由、モデル名の素通し、非 `@cf` 名の拒否、stream の拒否、偽認証、レート制限などを確認する。
- `cf build` 成功。生成された Worker 名は `ai`、AI バインディングあり、モデル名はアセット側にのみ存在することを生成物で確認済み。
- `cf dev` でのローカル動作と、無料枠を使い切った状態の実環境での応答は未検証。

### 実測例

デプロイ済み Worker を通し、7モデルに同じ課題（fortune 風の英文を1つ創作し、和訳を付ける）を依頼した際、いずれも本文を取得できた。以下はそのとき返された completion トークン数であり、モデルや条件、実行ごとに変わる。

| モデル | completion トークン数 |
|---|---:|
| llama-4-scout-17b-16e-instruct | 37 |
| llama-3.3-70b-instruct-fp8-fast | 67 |
| gpt-oss-120b | 271 |
| qwen3.8-27b | 338 |
| gpt-oss-20b | 945 |
| gemma-4-26b-a4b-it | 2,013 |
| glm-4.7-flash | 3,454 |

glm-4.7-flash は初回 `max_tokens` 2048 を使い切り本文が空となったが、4096 で再試行して成功した。llama-3.3-70b の生成文は、照合の結果、既存の諺の翻案だった。生成結果の独自性や正確さは利用者が確認する必要がある。

`@cf/deepseek-ai/deepseek-v4.1-flash-1017` は無料プランでエラー 5035 となった。このモデルは現在も単発質問テストページの選択肢に含まれるため、利用する場合は料金と支払い要件に注意する。

## ライセンス

[MIT License](./LICENSE)

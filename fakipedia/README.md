# Fakipedia

記事をAIがその場で生成する、架空の事典のCloudflare Worker。

トップページと `README.html`、`LICENSE.html` だけが実在し、`/wiki/*` の記事はすべてAIが生成したレスポンスそのものである。存在しない項目でも記事になるため、リンクを辿るほど項目が増えていく。

## 仕組み

- `/` — 実在の `index.html`。Fakipediaの概要と注意書き、関連項目にREADMEとLICENSE
- `/README.html`、`/LICENSE.html` — 実在の説明ページ
- `/wiki/項目名` — Workerがプロンプトを組み立て、AI Workerへ投げ、返ってきたHTMLをそのまま記事として返す
- ヘッダー（TOPへのリンクと検索窓）、フッター、共通の見た目はWorker側で固定する
- 生成結果はキャッシュされ、同じ項目は同じ記事になる

プロンプトの原則は、知っていることはその内容を、知らないことはもっともらしいウソを出力すること。

## 配慮

検索エンジンへの登録を避けるため、`robots.txt` で全拒否し、meta robotsと `X-Robots-Tag` ヘッダーに `noindex, nofollow, noarchive, nosnippet, noimageindex` を付け、リンクにも `rel="nofollow"` を付ける。記事の末尾には、AIが生成した架空の記事である旨を固定で表示する。

## 必要なもの

- OpenAI互換のChat Completions APIを返すAI Worker（service binding `AI`、接続先は `https://ai.skt001.workers.dev/v1/chat/completions` を想定）
- モデルは `@cf/meta/llama-3.3-70b-instruct-fp8-fast`

## デプロイ

```sh
npx wrangler deploy
```

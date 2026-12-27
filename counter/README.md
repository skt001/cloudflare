# cloudflare-simple-counter

このディレクトリには、ASCII アートでリクエスト数を表示するページと、
カウントを保存する Cloudflare Worker をまとめています。

デモ: [ASCII Counter](https://www.skt001.workers.dev/demo/counter/)

## 特徴

- Cloudflare Workers と Durable Objects を使い、リクエスト数を保存します。
- 取得した数値を 8x8 ピクセルフォントの画像として表示します。
- カウントするのは訪問者数ではなく、再読み込みなどを含むリクエスト数です。

## ファイル構成

- `index.html` — カウンターページ。
- `config.example.js` — Worker の URL を設定するひな形。
- `ascii.js`、`glyphs.js` — 8x8 ピクセルフォントを使って文字列を PNG に変換します。
- `worker/` — Durable Object を使ったカウント API と Wrangler の設定。

## 使い方

1. `worker/` をデプロイします（手順は [`worker/README.md`](./worker/README.md)）。
2. `config.example.js` を `config.js` にコピーし、デプロイした Worker の URL（`https://counter.<あなたのサブドメイン>.workers.dev/`）を設定します。
3. このディレクトリを静的ホスティング（GitHub Pages など）で公開し、`index.html` を開きます。

## 運用上の制約

- Worker は別オリジンからの GET を許可しており、URL を知っていれば誰でもカウントを増やせます。
- Worker の更新処理が失敗した場合、応答本文は `ERROR!` になります。詳しくは [Worker の README](./worker/README.md) を参照してください。

## ライセンス

[MIT License](./LICENSE)

const ROBOTS = "noindex, nofollow, noarchive, nosnippet, noimageindex";
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-robots-tag": ROBOTS,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const HEADER = `<header style="border-bottom:1px solid #a2a9b1;padding:8px 0;margin-bottom:16px;display:flex;gap:16px;align-items:center">
<a href="/" rel="nofollow" style="font-weight:bold;text-decoration:none;color:#202122">Fakipedia</a>
<form onsubmit="location.href='/wiki/'+encodeURIComponent(document.getElementById('q').value);return false" style="margin:0">
<input id="q" placeholder="項目名" style="font-size:15px;padding:5px"> <button style="font-size:15px;padding:5px 12px">検索</button>
</form>
</header>`;

const INDEX = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="robots" content="${ROBOTS}">
<meta name="googlebot" content="${ROBOTS}">
<title>Fakipedia</title>
<style>body{font-family:serif;max-width:720px;margin:24px auto;padding:0 16px;line-height:1.7;color:#202122}h1,h2{border-bottom:1px solid #a2a9b1;font-weight:normal}</style>
</head>
<body>
${HEADER}
<h1>Fakipedia</h1>
<div id="toc">
<h2>目次</h2>
<ul>
<li><a href="#summary">概要</a></li>
<li><a href="#related">関連項目</a></li>
</ul>
</div>
<h2 id="summary">概要</h2>
<p><b>Fakipedia</b>は、記事をAIがその場で生成する架空の事典である。項目名を検索すると、その項目の記事が生成されて表示される。存在しない項目でも記事になるため、リンクを辿るほど項目が増えていく。</p>
<p>このトップページだけは生成ではなく、実際の説明である。生成された記事の内容は事実とは限らず、実在の人物・団体・出来事についても架空の記述を含む。情報源として利用しないこと。</p>
<h2 id="related">関連項目</h2>
<ul>
<li><a href="/README.html" rel="nofollow">README</a></li>
<li><a href="/LICENSE.html" rel="nofollow">LICENSE</a></li>
</ul>
</body>
</html>`;

const README_PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="robots" content="${ROBOTS}">
<title>README - Fakipedia</title>
<style>body{font-family:serif;max-width:720px;margin:24px auto;padding:0 16px;line-height:1.7;color:#202122}h1,h2{border-bottom:1px solid #a2a9b1;font-weight:normal}</style>
</head>
<body>
${HEADER}
<h1>README</h1>
<p>Fakipediaは、Cloudflare Workers上で動く架空の事典である。トップページとこのページ、LICENSEページだけが実在し、/wiki/配下の記事はすべてAIがその場で生成する。</p>
<h2>仕組み</h2>
<p>項目名を含むURLへアクセスすると、Workerがプロンプトを組み立て、AI Workerへ投げ、返ってきたHTMLをそのまま記事として返す。ヘッダーとフッターと共通の見た目はWorker側で固定する。生成結果はキャッシュされ、同じ項目は同じ記事になる。</p>
<h2>注意</h2>
<p>記事の内容は架空であり、事実の情報源ではない。検索エンジンへの登録を避けるため、robots.txtとmeta robotsとX-Robots-Tagで索引を拒否している。</p>
</body>
</html>`;

const LICENSE_PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="robots" content="${ROBOTS}">
<title>LICENSE - Fakipedia</title>
<style>body{font-family:serif;max-width:720px;margin:24px auto;padding:0 16px;line-height:1.7;color:#202122}h1,h2{border-bottom:1px solid #a2a9b1;font-weight:normal}</style>
</head>
<body>
${HEADER}
<h1>LICENSE</h1>
<p>生成された記事はAIによる架空の文章であり、正確性は保証されない。実在の人物・団体・出来事への言及があっても、それは生成結果であり、事実の主張ではない。</p>
<p>記事の利用は自己責任とする。運営者は、記事の内容によって生じた損害について責任を負わない。</p>
<p>トップページ、README、LICENSEの文章は運営者が用意した実在の説明である。</p>
</body>
</html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: { "content-type": "text/plain", "x-robots-tag": ROBOTS },
      });
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(INDEX, { headers: HEADERS });
    }
    if (url.pathname === "/README.html") {
      return new Response(README_PAGE, { headers: HEADERS });
    }
    if (url.pathname === "/LICENSE.html") {
      return new Response(LICENSE_PAGE, { headers: HEADERS });
    }
    if (!url.pathname.startsWith("/wiki/")) {
      return new Response("Not Found", { status: 404, headers: HEADERS });
    }
    const title = decodeURIComponent(url.pathname.slice(6)).replace(/_/g, " ").slice(0, 200);
    if (!title) return Response.redirect(url.origin + "/", 302);

    const cache = caches.default;
    const cacheKey = new Request(url.origin + "/wiki/" + encodeURIComponent(title));
    const hit = await cache.match(cacheKey);
    if (hit) return hit;

    const prompt = [
      "あなたは架空の事典Fakipediaの記事生成器です。",
      "項目「" + title + "」の記事を、完全なHTML文書として1つだけ出力してください。",
      "条件:",
      "- <!DOCTYPE html>から</html>まで。説明文やコードフェンスは付けない",
      '- headに <meta name="robots" content="' + ROBOTS + '"> を入れる',
      "- titleは「" + title + " - Fakipedia」",
      "- Wikipedia風の見た目: serif、見出しに下線、目次、概要、本文の節を3つ以上",
      "- 関連項目の節を置き、リンクは /wiki/項目名 形式で3つ以上、rel=\"nofollow\" を付ける",
      "- 知っていることはその内容を正確に書く。知らないことは、もっともらしい内容で補って書く",
      "- 日本語で書く",
    ].join("\n");

    const res = await env.AI.fetch("https://ai.skt001.workers.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fakipedia@example.com",
        "user-agent": "fakipedia-worker",
      },
      body: JSON.stringify({
        model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 3000,
      }),
    });
    if (!res.ok) {
      return new Response("生成に失敗しました (" + res.status + ")", { status: 502, headers: HEADERS });
    }
    const data = await res.json();
    let html = data.choices?.[0]?.message?.content || "";
    html = html.replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/, "").trim();
    if (!html.toLowerCase().startsWith("<!doctype")) {
      html = "<!DOCTYPE html><html lang=\"ja\"><head><meta charset=\"utf-8\">" +
        '<meta name="robots" content="' + ROBOTS + '"><title>' + title +
        " - Fakipedia</title></head><body><pre>" +
        html.replace(/&/g, "&amp;").replace(/</g, "&lt;") +
        "</pre></body></html>";
    }
    const sharedStyle = "<style>body{font-family:serif !important;max-width:720px !important;margin:24px auto !important;padding:0 16px !important;line-height:1.7 !important;color:#202122 !important;background:#fff !important}h1,h2,h3,h4,h5,h6{border-bottom:1px solid #a2a9b1 !important;font-weight:normal !important}</style>";
    if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, sharedStyle + "</head>");
    html = html.replace(/<header[\s\S]*?<\/header>/i, "");
    if (/<body[^>]*>/i.test(html)) html = html.replace(/<body[^>]*>/i, (m) => m + HEADER);
    else html = HEADER + html;
    const footer = '<footer style="border-top:1px solid #a2a9b1;margin-top:32px;padding-top:8px;font-size:14px;color:#54595d">この記事はAIが生成した架空の記事です</footer>';
    html = html.replace(/この記事はAIが生成した架空の記事です。?/g, "");
    if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, footer + "</body>");
    else html = html + footer;
    const response = new Response(html, {
      headers: { ...HEADERS, "cache-control": "public, max-age=86400" },
    });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  },
};

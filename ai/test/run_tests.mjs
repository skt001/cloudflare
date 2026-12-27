// Local mock test: verifies the OpenAI-compatible surface — the Worker
// passes the caller-supplied model name through to the AI binding
// unchanged, wraps the reply in a chat.completion object, returns an
// empty model list, rejects streaming, and enforces the pseudo-auth and
// the abuse limits. Run: npm test
import worker from "../src/index.js";

let lastCall = null;
const env = {
  AI: {
    async run(model, inputs) {
      lastCall = { model, inputs };
      return { response: "ok-response", usage: { prompt_tokens: 3, completion_tokens: 2 } };
    },
  },
};

const CHAT_URL = "https://example.workers.dev/v1/chat/completions";

function post(body, headers = {}) {
  return new Request(CHAT_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tester@example.com", ...headers },
    body: JSON.stringify(body),
  });
}

let failures = 0;
function check(name, cond) {
  console.log((cond ? "PASS" : "FAIL") + " " + name);
  if (!cond) failures++;
}

const SAMPLE = {
  model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hello" },
  ],
};

// 1. chat completion: pass-through and OpenAI-shaped response
{
  const res = await worker.fetch(post(SAMPLE), env);
  const data = await res.json();
  check("chat: status 200", res.status === 200);
  check("chat: model passed through", lastCall.model === SAMPLE.model);
  check("chat: messages passed through", JSON.stringify(lastCall.inputs.messages) === JSON.stringify(SAMPLE.messages));
  check("chat: default max_tokens 4096", lastCall.inputs.max_tokens === 4096);
  check("chat: object is chat.completion", data.object === "chat.completion");
  check("chat: id prefix", typeof data.id === "string" && data.id.startsWith("chatcmpl-"));
  check("chat: model echoed", data.model === SAMPLE.model);
  check("chat: choice content", data.choices?.[0]?.message?.content === "ok-response");
  check("chat: choice role", data.choices?.[0]?.message?.role === "assistant");
  check("chat: unknown finish_reason is null", data.choices?.[0]?.finish_reason === null);
  check("chat: usage totals", data.usage?.prompt_tokens === 3 && data.usage?.completion_tokens === 2 && data.usage?.total_tokens === 5);
}

// 1b. models that return a full chat.completion object (gpt-oss etc.)
{
  const oaiEnv = {
    AI: {
      async run(model, inputs) {
        lastCall = { model, inputs };
        return {
          id: "chatcmpl-x", object: "chat.completion", model,
          choices: [{ index: 0, message: { role: "assistant", content: "from-choices" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
        };
      },
    },
  };
  const res = await worker.fetch(post({ model: "@cf/openai/gpt-oss-120b", messages: SAMPLE.messages }), oaiEnv);
  const data = await res.json();
  check("choices-shape: status 200", res.status === 200);
  check("choices-shape: content extracted", data.choices?.[0]?.message?.content === "from-choices");
  check("choices-shape: finish reason preserved", data.choices?.[0]?.finish_reason === "stop");
  check("choices-shape: usage taken over", data.usage?.total_tokens === 12);
}

{
  for (const result of [
    { choices: [{ message: { content: "" }, finish_reason: "length" }] },
    { response: "", finish_reason: "length" },
  ]) {
    const res = await worker.fetch(post(SAMPLE), { AI: { async run() { return result; } } });
    const data = await res.json();
    check("truncated: empty content and length preserved",
      res.status === 200 && data.choices?.[0]?.message?.content === "" && data.choices?.[0]?.finish_reason === "length");
  }
  const res = await worker.fetch(post(SAMPLE), { AI: { async run() { return null; } } });
  check("invalid upstream response: 502", res.status === 502);
}

// 2. max_tokens passed through unclamped, temperature passed through
{
  const res = await worker.fetch(post({ ...SAMPLE, max_tokens: 99999, temperature: 0.7 }), env);
  check("options: status 200", res.status === 200);
  check("options: max_tokens passed through", lastCall.inputs.max_tokens === 99999);
  check("options: temperature passed", lastCall.inputs.temperature === 0.7);
}

// 3. streaming is rejected
{
  lastCall = null;
  const res = await worker.fetch(post({ ...SAMPLE, stream: true }), env);
  const data = await res.json();
  check("stream: status 400", res.status === 400);
  check("stream: AI not called", lastCall === null);
  check("stream: error mentions streaming", (data.error?.message ?? "").includes("streaming"));
}

// 4. non-@cf model names and bad messages are rejected before any AI call
{
  lastCall = null;
  const r1 = await worker.fetch(post({ model: "openai/gpt-5", messages: SAMPLE.messages }), env);
  const d1 = await r1.json();
  check("reject: foreign model 400", r1.status === 400);
  check("reject: OpenAI error shape", d1.error && d1.error.type === "invalid_request_error" && typeof d1.error.message === "string");
  check("reject: AI not called", lastCall === null);
  const r2 = await worker.fetch(post({ model: SAMPLE.model, messages: [{ role: "root", content: "x" }] }), env);
  check("reject: bad role 400", r2.status === 400);
  const r3 = await worker.fetch(post({ model: SAMPLE.model, messages: [] }), env);
  check("reject: empty messages 400", r3.status === 400);
}

// 5. AI errors surface as 502 api_error
{
  const badEnv = { AI: { async run() { throw new Error("neurons exhausted"); } } };
  const res = await worker.fetch(post(SAMPLE), badEnv);
  const data = await res.json();
  check("ai error: status 502", res.status === 502);
  check("ai error: type api_error", data.error?.type === "api_error");
  check("ai error: message", (data.error?.message ?? "").includes("neurons exhausted"));
}

// 6. GET /v1/models returns an empty list (with auth), GET / describes
{
  const res = await worker.fetch(new Request("https://example.workers.dev/v1/models", {
    headers: { authorization: "Bearer tester@example.com" },
  }), env);
  const data = await res.json();
  check("models: status 200", res.status === 200);
  check("models: empty list", data.object === "list" && Array.isArray(data.data) && data.data.length === 0);

  const noAuth = await worker.fetch(new Request("https://example.workers.dev/v1/models"), env);
  check("models: no key 401", noAuth.status === 401);

  const root = await worker.fetch(new Request("https://example.workers.dev/"), env);
  const text = await root.text();
  check("GET /: status 200", root.status === 200);
  check("GET /: contains no @cf/ model name", !text.includes("@cf/"));

  const old = await worker.fetch(post(SAMPLE, {}, ), env).catch(() => null);
  const oldPath = await worker.fetch(new Request("https://example.workers.dev/api/v1/chat", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tester@example.com" },
    body: JSON.stringify(SAMPLE),
  }), env);
  check("old /api/v1/chat: 404", oldPath.status === 404);
}

// 7. Worker source itself contains no concrete model name
{
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const concrete = src.match(/@cf\/[a-z0-9-]+\/[a-z0-9]/i);
  check("source: no concrete model name in Worker code", concrete === null);
}

// 8. pseudo-auth: email-like API key required
{
  const noKey = new Request(CHAT_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(SAMPLE),
  });
  lastCall = null;
  const r1 = await worker.fetch(noKey, env);
  const d1 = await r1.json();
  check("auth: missing key 401", r1.status === 401);
  check("auth: type authentication_error", d1.error?.type === "authentication_error");
  check("auth: AI not called without key", lastCall === null);

  const r2 = await worker.fetch(post(SAMPLE, { authorization: "Bearer not-an-email" }), env);
  check("auth: non-email-like key 401", r2.status === 401);

  const r3 = await worker.fetch(post(SAMPLE, { authorization: "", "x-api-key": "someone@mail.example.jp" }), env);
  check("auth: x-api-key header accepted", r3.status === 200);

  // WHATWG shape: these malformed keys are rejected
  for (const bad of ["a@.b.c", "a@b.c.", "a@-b.c", "a@b-.c", "a@b..c"]) {
    const rb = await worker.fetch(post(SAMPLE, { authorization: "Bearer " + bad }), env);
    check(`auth: WHATWG rejects ${bad}`, rb.status === 401);
  }
  // WHATWG shape: no dot in the domain is acceptable
  const rNoDot = await worker.fetch(post(SAMPLE, { authorization: "Bearer a@localhost" }), env);
  check("auth: WHATWG accepts dotless domain", rNoDot.status === 200);
}

// 9. security: content-type, body size, headers, rate limit
{
  const wrongType = new Request(CHAT_URL, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: "Bearer tester@example.com" },
    body: "hello",
  });
  const r1 = await worker.fetch(wrongType, env);
  check("security: non-JSON content-type 415", r1.status === 415);

  const big = await worker.fetch(post({ model: SAMPLE.model, messages: [{ role: "user", content: "x".repeat(4097) }] }, { authorization: "Bearer big@example.com" }), env);
  check("limits: total over 4096 chars is 400", big.status === 400);

  const atLimit = await worker.fetch(post({ model: SAMPLE.model, messages: [{ role: "user", content: "x".repeat(4096) }] }, { authorization: "Bearer exact@example.com" }), env);
  check("limits: total exactly 4096 chars is 200", atLimit.status === 200);

  const key64 = "a".repeat(59) + "@b.co";
  const key65 = "a".repeat(60) + "@b.co";
  const rk64 = await worker.fetch(post(SAMPLE, { authorization: "Bearer " + key64 }), env);
  check("limits: 64-char API key accepted", rk64.status === 200);
  const rk65 = await worker.fetch(post(SAMPLE, { authorization: "Bearer " + key65 }), env);
  check("limits: 65-char API key is 401", rk65.status === 401);

  const okRes = await worker.fetch(post(SAMPLE, { authorization: "Bearer hdr@example.com" }), env);
  check("security: no-store header", okRes.headers.get("cache-control") === "no-store");
  check("security: nosniff header", okRes.headers.get("x-content-type-options") === "nosniff");

  let lastStatus = 0;
  for (let i = 0; i < 31; i++) {
    const r = await worker.fetch(post(SAMPLE, { authorization: "Bearer rl@example.com" }), env);
    lastStatus = r.status;
  }
  check("security: 31st request in a minute is 429", lastStatus === 429);
}

// 10. UI: empty output leaves the input intact; partial output is shown with a warning
{
  const { readFile } = await import("node:fs/promises");
  const { createContext, runInContext } = await import("node:vm");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];

  async function sendWith(content, finishReason) {
    const elements = {};
    for (const id of ["log", "syslog", "modelSelect", "modelInput", "apiKey", "instruction", "endpoint", "input", "send", "clear"]) {
      elements[id] = { value: "", textContent: "", addEventListener() {} };
    }
    elements.modelSelect.value = "@cf/test/model";
    elements.apiKey.value = "tester@example.com";
    elements.input.value = "hello";
    const context = createContext({
      document: { getElementById(id) { return elements[id]; } },
      fetch: async () => ({ ok: true, json: async () => ({
        choices: [{ message: { content }, finish_reason: finishReason }],
      }) }),
    });
    runInContext(script, context);
    await runInContext("send()", context);
    return elements;
  }

  const empty = await sendWith("", "length");
  check("UI: empty truncated response retains input and logs error",
    empty.input.value === "hello" && empty.log.value === "" && empty.syslog.textContent.includes("トークン上限"));
  const partial = await sendWith("partial", "length");
  check("UI: partial response is shown with warning",
    partial.input.value === "" && partial.log.value.includes("partial") && partial.syslog.textContent.includes("途中で終了"));
}

console.log(failures === 0 ? "ALL TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);

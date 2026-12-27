// OpenAI-compatible, model-agnostic Workers AI relay.
//
// This Worker intentionally contains NO model name. The caller (an
// external OpenAI-style app, or the bundled test chat page) sends the
// model name together with the messages, and the Worker passes both to
// the AI binding unchanged. Authentication to Cloudflare is the binding
// itself, so no Cloudflare API key or token is used anywhere.
//
// Only Workers AI model names ("@cf/...") are accepted. This is a
// format restriction, not a guarantee of free usage: some models require
// paid billing, and usage above the free allocation can incur charges.
//
// Pseudo-authentication: the API key is any email-like string. Unlike
// cloudflare-simple-admin, there is no password, allowlist, or secret
// to compare against; the key is a self-declared caller name that only
// has to look like an email address. It exists so OpenAI-style clients
// (which require a non-empty API key) have something meaningful to send,
// and so requests carry a nominal caller identity. The shape is the
// WHATWG HTML Standard's "valid email address" pattern (the one
// browsers use for <input type=email>), a deliberate simplification of
// RFC 5322: the domain needs no dot and dots may sit anywhere in the
// local part, but domain labels follow the LDH rule and non-ASCII
// characters are rejected.
//
// Streaming is not supported: requests are answered with one complete
// chat.completion object. GET /v1/models returns an empty list, because
// a Worker that holds no model names has nothing to list.

const EMAIL_LIKE = /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
// Size limits are aligned with the companion 2ch service's post
// format: the API key (the caller's declared name, like the mail
// field of a post) is at most 64 characters, and the total message
// content of one request (one post's body) is at most 4,096
// characters. Other size caps (body bytes, message count) are
// intentionally absent; the models' context windows and the free
// allocation are the effective bounds.
const MAX_API_KEY_LENGTH = 64;
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_BUCKETS = 10000;

const MAX_MODEL_LENGTH = 128;
const MODEL_PATTERN = /^@cf\/[A-Za-z0-9._/-]+$/;
const MAX_TOTAL_CHARS = 4096;
const ROLES = new Set(["system", "user", "assistant"]);
const DEFAULT_MAX_TOKENS = 4096;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

// OpenAI-style error body: {error: {message, type, code}}
function errorJson(message, type, code, status, extraHeaders = {}) {
  return json({ error: { message, type, code } }, status, extraHeaders);
}

function invalidRequest(message, code = "invalid_request") {
  return errorJson(message, "invalid_request_error", code, 400);
}

// Best-effort rate limiting, per isolate: at most RATE_LIMIT_MAX calls
// per RATE_LIMIT_WINDOW_MS for each (IP, API key) pair. State is held in
// memory only, so limits are approximate across isolates; the purpose is
// to blunt casual abuse of the shared free allocation, not to meter it.
const rateBuckets = new Map();

function rateLimited(bucketKey, now) {
  const stamps = (rateBuckets.get(bucketKey) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (stamps.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(bucketKey, stamps);
    return true;
  }
  stamps.push(now);
  rateBuckets.set(bucketKey, stamps);
  // Cap the number of buckets: Map preserves insertion order, so
  // deleting the first key evicts the oldest bucket.
  while (rateBuckets.size > RATE_LIMIT_MAX_BUCKETS) {
    rateBuckets.delete(rateBuckets.keys().next().value);
  }
  return false;
}

function apiKeyOf(request) {
  const auth = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  const plain = request.headers.get("x-api-key");
  return plain ? plain.trim() : "";
}

function checkAuth(request) {
  const apiKey = apiKeyOf(request);
  if (apiKey.length > MAX_API_KEY_LENGTH || !EMAIL_LIKE.test(apiKey)) {
    return {
      error: errorJson(
        "API key must be an email-like string (Authorization: Bearer <key> or x-api-key header)",
        "authentication_error",
        "unauthorized",
        401,
      ),
    };
  }
  return { apiKey };
}

function validateChatRequest(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "request body must be a JSON object" };
  }
  if (body.stream) {
    return { error: "streaming is not supported by this endpoint" };
  }

  const model = body.model;
  if (typeof model !== "string" || model.length === 0) {
    return { error: "model is required (a Workers AI model name such as @cf/...)" };
  }
  if (model.length > MAX_MODEL_LENGTH || !MODEL_PATTERN.test(model)) {
    return { error: "model must be a Workers AI model name starting with @cf/" };
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { error: "messages is required and must be a non-empty array" };
  }

  let total = 0;
  for (const m of messages) {
    if (m === null || typeof m !== "object" || !ROLES.has(m.role) || typeof m.content !== "string") {
      return { error: "each message must be {role: system|user|assistant, content: string}" };
    }
    total += m.content.length;
  }
  if (total > MAX_TOTAL_CHARS) {
    return { error: `total message content must be at most ${MAX_TOTAL_CHARS} characters` };
  }

  let maxTokens = DEFAULT_MAX_TOKENS;
  const requested = body.max_tokens ?? body.max_completion_tokens;
  if (requested !== undefined) {
    if (!Number.isInteger(requested) || requested < 1) {
      return { error: "max_tokens must be a positive integer" };
    }
    maxTokens = requested;
  }

  const inputs = { messages, max_tokens: maxTokens };
  if (typeof body.temperature === "number" && body.temperature >= 0 && body.temperature <= 2) {
    inputs.temperature = body.temperature;
  }

  return { model, inputs };
}

// The shape of the AI binding's result depends on the model family:
// most models return {response: "..."}, while newer ones (gpt-oss,
// gemma, ...) return a complete OpenAI chat.completion object whose
// text lives in choices[0].message.content. Read the plain field
// first and fall back to the OpenAI shape, so the relay works for
// every family. This absorbs an envelope difference only; the Worker
// still makes no decision about models or content.
function extractContent(result) {
  if (result && typeof result.response === "string" && result.response.length > 0) {
    return result.response;
  }
  const fromChoices = result?.choices?.[0]?.message?.content;
  if (typeof fromChoices === "string") {
    return fromChoices;
  }
  return (result && typeof result.response === "string") ? result.response : "";
}

async function handleChatCompletions(request, env) {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return errorJson("Content-Type must be application/json", "invalid_request_error", "unsupported_media_type", 415);
  }

  const auth = checkAuth(request);
  if (auth.error) return auth.error;

  const bucketKey = (request.headers.get("cf-connecting-ip") ?? "unknown") + "|" + auth.apiKey;
  if (rateLimited(bucketKey, Date.now())) {
    return errorJson("too many requests, try again later", "rate_limit_error", "rate_limited", 429, { "retry-after": "60" });
  }

  const rawBody = await request.text();

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return invalidRequest("request body is not valid JSON", "invalid_json");
  }

  const checked = validateChatRequest(body);
  if (checked.error) {
    return invalidRequest(checked.error);
  }

  let result;
  try {
    result = await env.AI.run(checked.model, checked.inputs);
  } catch (e) {
    return errorJson(String(e && e.message ? e.message : e), "api_error", "ai_error", 502);
  }
  if (!result || typeof result !== "object") {
    return errorJson("Workers AI returned an invalid response", "api_error", "ai_error", 502);
  }

  const usage = result.usage ?? {};
  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  const reason = result.choices?.[0]?.finish_reason ?? result.finish_reason;

  return json({
    id: "chatcmpl-" + crypto.randomUUID(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: checked.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: extractContent(result) },
        finish_reason: typeof reason === "string" ? reason : null,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: usage.total_tokens ?? promptTokens + completionTokens,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, GET, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-api-key",
          "access-control-max-age": "86400",
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      return handleChatCompletions(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      const auth = checkAuth(request);
      if (auth.error) return auth.error;
      // This Worker holds no model names, so the list is empty by design.
      return json({ object: "list", data: [] });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        service: "workers-ai-relay",
        description:
          "OpenAI-compatible relay. POST /v1/chat/completions with {model, messages} and an email-like API key. The model name is supplied by the caller; this Worker defines none.",
      });
    }

    return errorJson("not found", "invalid_request_error", "not_found", 404);
  },
};

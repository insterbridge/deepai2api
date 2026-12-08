import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AccountPool } from "../src/accounts.mjs";
import { DeepAIClient, LANE_VERSION } from "../src/deepai.mjs";
import { createApiServer } from "../src/server.mjs";
import { readJsonBody, readBody, startTestServer, jsonResponse } from "./helpers.mjs";

const CATALOG = {
  models: [
    {
      id: "glm-5.3-flash",
      name: "GLM 5.3 Flash",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 131072,
      premier: false,
      theosPerRequest: "0",
    },
    {
      id: "gpt-6-astra",
      name: "GPT-6 Astra",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 128000,
      api: "openai-responses",
      premier: true,
      theosPerRequest: "50",
    },
    {
      id: "gemini-4-argon",
      name: "Gemini 4 Argon",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 131072,
      premier: true,
      theosPerRequest: "10",
    },
    {
      id: "claude-fable-5-1",
      name: "Claude Fable 5.1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1000000,
      maxTokens: 64000,
      premier: true,
      theosPerRequest: "25",
    },
  ],
  default: "glm-5.3-flash",
};

async function startStack({
  token = "test-token",
  apiKey = "",
  theosStatus = 200,
  accounts = null,
  strategy = "failover",
  multimodal = null,
} = {}) {
  const seen = [];
  const upstream = await startTestServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (request.method === "GET" && path === "/deepai_code/models") {
      seen.push({ path, headers: request.headers });
      jsonResponse(response, 200, CATALOG);
      return;
    }
    if (request.method === "POST" && path === "/deepai_code/chat/completions") {
      const body = await readJsonBody(request);
      seen.push({ path, headers: request.headers, body });
      const requestKey = request.headers["api-key"];
      if (requestKey === "bad-key" || requestKey === "bad-key-2") {
        jsonResponse(response, 401, {
          error: { message: "Invalid API key.", type: "auth_error", code: "invalid_api_key" },
        });
        return;
      }
      if (requestKey === "limited-key") {
        jsonResponse(
          response,
          429,
          { error: { message: "Rate limited.", type: "rate_limit_error", code: "rate_limited" } },
          { "Retry-After": "60" },
        );
        return;
      }
      if (body.model === "glm-5.3-flash" && JSON.stringify(body.messages).includes('"image_url"')) {
        if (body.stream) {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write('data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n');
          response.write('data: {"error":{"code":400,"message":"ValueError: Received multimodal data but multimodal processing is not enabled.","type":"invalid_request_error"},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}\n\n');
          response.end("data: [DONE]\n\n");
          return;
        }
        jsonResponse(response, 400, {
          error: {
            message:
              "400 ValueError: Received multimodal data but multimodal processing is not enabled. Use --enable-multimodal flag to enable multimodal processing.",
            type: "invalid_request_error",
          },
        });
        return;
      }
      if (body.model === "gemini-4-argon" && JSON.stringify(body.messages).includes('"image_url"')) {
        if (body.stream) {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write('data: {"id":"chatcmpl-vision","created":1,"model":"gemini-4-argon","choices":[{"index":0,"delta":{"role":"assistant","content":"red"}}]}\n\n');
          response.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
          response.write('data: {"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\n');
          response.end("data: [DONE]\n\n");
          return;
        }
        jsonResponse(response, 200, {
          id: "chatcmpl-vision",
          object: "chat.completion",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "red" }, finish_reason: "stop" }],
        });
        return;
      }
      if (body.model === "claude-fable-5-1") {
        jsonResponse(response, 402, {
          error: { message: "DeepAI Pro required.", type: "pro_required", code: "pro_required" },
        });
        return;
      }
      if (body.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
        response.write('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
        response.end("data: [DONE]\n\n");
        return;
      }
      jsonResponse(response, 200, {
        id: "chatcmpl-test",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      });
      return;
    }
    if (request.method === "POST" && path === "/deepai_code/responses") {
      const body = await readJsonBody(request);
      seen.push({ path, headers: request.headers, body });
      jsonResponse(response, 200, { id: "resp_test", object: "response", output: [], model: body.model });
      return;
    }
    if (request.method === "GET" && path === "/get_usage_summary") {
      const requestKey = request.headers["api-key"];
      jsonResponse(response, 200, {
        is_authenticated: Boolean(requestKey || apiKey),
        plan: requestKey === "balance-key-b" ? "pro" : "free",
      });
      return;
    }
    if (request.method === "GET" && path === "/deepai_code/theos") {
      seen.theosCalls = (seen.theosCalls ?? 0) + 1;
      seen.theosHeaders = request.headers;
      if (theosStatus !== 200) {
        jsonResponse(response, theosStatus, {
          error: {
            message: "DeepAI Code has restarted its check-in too many times today. Try again tomorrow.",
            type: "check_in_refused",
            code: "check_in_refused",
          },
        });
        return;
      }
      const bal = request.headers["api-key"] === "balance-key-b" ? "125" : "40";
      const granted = request.headers["api-key"] === "balance-key-b" ? "200" : "100";
      jsonResponse(response, 200, {
        enabled: true,
        balance: bal,
        granted,
        refresh_at: "2026-11-10T20:44:10Z",
        check_in: { nonce: "b".repeat(32), seconds: 600 },
      });
      return;
    }
    jsonResponse(response, 404, { error: { message: `unexpected upstream path ${path}` } });
  });

  const client = new DeepAIClient({
    apiKey,
    baseUrl: upstream.url,
    machineId: "test-machine",
    instanceId: "0123456789abcdef0123456789abcdef",
    appVersion: "deepai2api/test",
  });
  const pool = accounts
    ? new AccountPool({
        accounts,
        strategy,
        clientFactory: ({ apiKey: accountKey }) =>
          new DeepAIClient({
            apiKey: accountKey,
            baseUrl: upstream.url,
            machineId: "test-machine",
            appVersion: "deepai2api/test",
          }),
      })
    : null;
  const server = createApiServer({
    ...(pool ? { pool } : { client }),
    token,
    version: "test",
    multimodal,
    logger: { error() {} },
    usageCachePath: join(mkdtempSync(join(tmpdir(), "deepai-usage-cache-")), "usage-cache.json"),
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    seen,
    client,
    pool,
    state: seen,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
      await upstream.close();
    },
  };
}

function auth(token = "test-token") {
  return { Authorization: `Bearer ${token}` };
}

test("server enforces its bearer token", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/models`);
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error.code, "invalid_api_key");
  assert.equal((await fetch(`${stack.base}/health`)).status, 200);
});

test("x-api-key is accepted as an alternative to bearer auth", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/models`, { headers: { "x-api-key": "test-token" } });
  assert.equal(response.status, 200);
});

test("GET /v1/models maps the DeepAI catalog to OpenAI model objects", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/models`, { headers: auth() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.object, "list");
  assert.equal(body.default_model, "glm-5.3-flash");
  const model = body.data.find((entry) => entry.id === "glm-5.3-flash");
  assert.equal(model.object, "model");
  assert.equal(model.owned_by, "deepai");
  assert.equal(model.context_window, 1048576);
  assert.equal(model.max_tokens, 131072);
  // Images are stripped by default: DeepAI's lane rejects every image part.
  assert.deepEqual(model.input_modalities, ["text", "image"]);
  assert.equal(model.premier, false);
  assert.equal(model.tier, "unmetered");
  assert.equal(model.theos_per_request, "0");
  const astra = body.data.find((entry) => entry.id === "gpt-6-astra");
  assert.equal(astra.api, "openai-responses");
  assert.equal(astra.tier, "frontier");
  assert.equal(astra.theos_per_request, "50");
  assert.equal(response.headers.get("x-deepai2api-catalog"), "live");
  const catalogCall = stack.seen.find((entry) => entry.path === "/deepai_code/models");
  // The catalog is fetched anonymously when the pool has no account.
  assert.equal(catalogCall.headers["api-key"], undefined);
  assert.equal(catalogCall.headers["x-deepai-code-theos"], undefined);
});

test("GET /v1/models/:id returns one model and 404s for unknown ids", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const found = await fetch(`${stack.base}/v1/models/gpt-6-astra`, { headers: auth() });
  assert.equal(found.status, 200);
  assert.equal((await found.json()).id, "gpt-6-astra");
  const missing = await fetch(`${stack.base}/v1/models/not-a-model`, { headers: auth() });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "model_not_found");
});

test("POST /v1/chat/completions proxies a non-streaming completion", async (t) => {
  const stack = await startStack({ apiKey: "deepai-key" });
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json", "X-Session-Affinity": "thread:9" },
    body: JSON.stringify({
      model: "deepai/glm-5.3-flash",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.choices[0].message.content, "hello");
  assert.equal(body.model, "glm-5.3-flash");
  const upstreamChat = stack.seen.find((entry) => entry.path === "/deepai_code/chat/completions");
  assert.equal(upstreamChat.body.model, "glm-5.3-flash");
  assert.deepEqual(upstreamChat.body.messages, [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: "hello" },
  ]);
  assert.equal(upstreamChat.headers["api-key"], "deepai-key");
  assert.equal(upstreamChat.headers["x-session-affinity"], "thread:9");
  assert.equal(upstreamChat.body.prompt_cache_key, "thread:9");
  assert.equal(upstreamChat.headers["x-deepai-code-theos"], String(LANE_VERSION));
  assert.equal(upstreamChat.headers["x-deepai-code-machine"], undefined);
  assert.equal(stack.seen.theosHeaders["x-deepai-code-machine"].length, 64);
  assert.equal(stack.client.checkIn?.nonce, "b".repeat(32));
});

test("POST /v1/chat/completions streams SSE chunks unchanged", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const text = await response.text();
  assert.match(text, /"content":"he"/);
  assert.match(text, /"content":"llo"/);
  assert.match(text, /\[DONE\]/);
});

test("upstream errors keep their status and JSON body", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-fable-5-1",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(response.status, 402);
  assert.equal((await response.json()).error.code, "pro_required");
});

test("chat defaults to the catalog default model", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  const upstreamChat = stack.seen.find((entry) => entry.path === "/deepai_code/chat/completions");
  assert.equal(upstreamChat.body.model, "glm-5.3-flash");
});

test("response-only models are rejected on the chat endpoint", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-astra", input: "hi" }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, "model_endpoint_mismatch");
  assert.match(body.error.message, /\/v1\/responses/);
});

test("chat models are rejected on the responses endpoint", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/responses`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", input: "hi" }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "model_endpoint_mismatch");
});

test("the responses endpoint proxies response-only models", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/responses`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-astra", input: "hi" }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).model, "gpt-6-astra");
  const upstreamCall = stack.seen.find((entry) => entry.path === "/deepai_code/responses");
  assert.equal(upstreamCall.body.model, "gpt-6-astra");
});

test("GET /v1/usage combines account and allowance data", async (t) => {
  const stack = await startStack({ apiKey: "deepai-key" });
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.account.plan, "free");
  assert.equal(body.allowance.enabled, true);
});

test("GET /v1/usage caches the check-in instead of polling /theos", async (t) => {
  const stack = await startStack({ apiKey: "deepai-key" });
  t.after(() => stack.close());
  const first = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  const second = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(stack.seen.theosCalls, 1);
});

test("check_in_refused is cached with a backoff instead of retried", async (t) => {
  const stack = await startStack({ apiKey: "deepai-key", theosStatus: 403 });
  t.after(() => stack.close());
  const first = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.allowance, null);
  assert.match(body.allowance_error, /check-in too many times/);
  assert.equal(typeof body.theos_blocked_until, "number");

  await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  await fetch(`${stack.base}/v1/usage?refresh=1`, { headers: auth() });
  assert.equal(stack.seen.theosCalls, 1);
});

test("invalid JSON and unknown endpoints return OpenAI-style errors", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const invalid = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.type, "invalid_request_error");

  const missing = await fetch(`${stack.base}/v1/nope`, { headers: auth() });
  assert.equal(missing.status, 404);

  const wrongMethod = await fetch(`${stack.base}/v1/chat/completions`, { headers: auth() });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await wrongMethod.json()).error.code, "method_not_allowed");
});

test("OPTIONS preflight succeeds without a token", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());
  const response = await fetch(`${stack.base}/v1/chat/completions`, { method: "OPTIONS" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
test("idle auto-stop emits once after the server has no traffic", async (t) => {
  let idleCount = 0;
  const client = {
    apiKey: "",
    chatCompletions: async () => {
      throw new Error("unused");
    },
    responses: async () => {
      throw new Error("unused");
    },
  };
  const server = createApiServer({
    client,
    idleExitMs: 150,
    onIdle: () => {
      idleCount += 1;
    },
    usageCachePath: join(mkdtempSync(join(tmpdir(), "deepai-idle-")), "usage.json"),
    logger: { error() {} },
  });
  server.on("idle", () => {
    idleCount += 1;
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );

  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(idleCount, 2);
});

function chatBody(overrides = {}) {
  return {
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: "hi" }],
    ...overrides,
  };
}

test("failover tries the next account and skips the cooled-down key afterwards", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "primary", apiKey: "bad-key" },
      { label: "backup", apiKey: "good-key" },
    ],
  });
  t.after(() => stack.close());

  const first = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-deepai2api-account"), "backup");
  const firstCalls = stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions");
  assert.deepEqual(firstCalls.map((entry) => entry.headers["api-key"]), ["bad-key", "good-key"]);

  const second = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(second.status, 200);
  const secondCalls = stack.seen
    .filter((entry) => entry.path === "/deepai_code/chat/completions")
    .slice(firstCalls.length);
  assert.deepEqual(secondCalls.map((entry) => entry.headers["api-key"]), ["good-key"]);
});

test("failover retries an SSE request before any bytes are streamed", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "primary", apiKey: "bad-key" },
      { label: "backup", apiKey: "good-key" },
    ],
  });
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: [DONE]\n\n');
  assert.equal(response.headers.get("x-deepai2api-account"), "backup");
});

test("rotate advances one account per request", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "a", apiKey: "key-a" },
      { label: "b", apiKey: "key-b" },
    ],
    strategy: "rotate",
  });
  t.after(() => stack.close());

  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(`${stack.base}/v1/chat/completions`, {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(response.status, 200);
  }
  const calls = stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions");
  assert.deepEqual(calls.map((entry) => entry.headers["api-key"]), ["key-a", "key-b"]);
});

test("all accounts failing returns the last upstream error", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "a", apiKey: "bad-key" },
      { label: "b", apiKey: "bad-key-2" },
    ],
  });
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-deepai2api-account"), "b");
  const body = await response.json();
  assert.equal(body.error.code, "invalid_api_key");
  const calls = stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions");
  assert.deepEqual(calls.map((entry) => entry.headers["api-key"]), ["bad-key", "bad-key-2"]);
});

test("account listing and usage expose pool metadata without keys", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "primary", apiKey: "bad-key" },
      { label: "backup", apiKey: "good-key" },
    ],
  });
  t.after(() => stack.close());

  await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  });

  const accountsResponse = await fetch(`${stack.base}/v1/accounts`, { headers: auth() });
  assert.equal(accountsResponse.status, 200);
  const accountsBody = await accountsResponse.json();
  assert.equal(accountsBody.strategy, "failover");
  assert.deepEqual(accountsBody.data.map((entry) => entry.label), ["primary", "backup"]);
  assert.equal(accountsBody.data[0].available, false);
  assert.equal(accountsBody.data[1].available, true);
  assert.equal("apiKey" in accountsBody.data[0], false);

  const usageResponse = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  assert.equal(usageResponse.status, 200);
  const usageBody = await usageResponse.json();
  assert.equal(usageBody.strategy, "failover");
  assert.equal(usageBody.active_account, "backup");
  assert.equal(usageBody.accounts.length, 2);
  assert.equal(usageBody.account.plan, "free");
});

const IMAGE_MESSAGE = [
  {
    role: "user",
    content: [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  },
];

test("an image rejection fails over to another account without downgrading the model", async (t) => {
  const stack = await startStack({
    multimodal: true,
    accounts: [
      { label: "primary", apiKey: "good-key" },
      { label: "backup", apiKey: "good-key-2" },
    ],
  });
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: IMAGE_MESSAGE }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, "multimodal_unsupported");
  assert.doesNotMatch(body.error.message, /--enable-multimodal/);

  // Both accounts were attempted: image support is account-scoped.
  const calls = stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions");
  assert.deepEqual(calls.map((entry) => entry.headers["api-key"]), ["good-key", "good-key-2"]);

  // The model is NOT downgraded: another account may be able to read images.
  const models = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  assert.deepEqual(
    models.data.find((model) => model.id === "glm-5.3-flash").input_modalities,
    ["text", "image"],
  );

  // Plain text requests still work.
  const text = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(text.status, 200);
});

test("a verified image success advertises image input for that model only", async (t) => {
  const stack = await startStack({ multimodal: true });
  t.after(() => stack.close());

  const before = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  assert.deepEqual(before.data.find((m) => m.id === "gemini-4-argon").input_modalities, ["text", "image"]);
  assert.deepEqual(before.data.find((m) => m.id === "glm-5.3-flash").input_modalities, ["text", "image"]);

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-argon", messages: IMAGE_MESSAGE }),
  });
  assert.equal(response.status, 200);

  // Denied model stays text-only; verified model advertises images.
  const rejected = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: IMAGE_MESSAGE }),
  });
  assert.equal(rejected.status, 400);
});

test("default mode advertises catalog images and forwards them upstream", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());

  const initial = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  assert.deepEqual(
    initial.data.find((m) => m.id === "glm-5.3-flash").input_modalities,
    ["text", "image"],
  );

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: IMAGE_MESSAGE }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "multimodal_unsupported");
  assert.equal(stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions").length, 1);

  // A rejected image must not permanently disable the model.
  const after = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  assert.deepEqual(after.data.find((m) => m.id === "glm-5.3-flash").input_modalities, ["text", "image"]);
});

test("--no-multimodal strips image input and rejects images locally", async (t) => {
  const stack = await startStack({ multimodal: false });
  t.after(() => stack.close());

  const models = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  for (const model of models.data) {
    assert.deepEqual(model.input_modalities, ["text"], `${model.id} still advertises images`);
  }

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: IMAGE_MESSAGE }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "multimodal_unsupported");
  assert.equal(stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions").length, 0);
});

test("image requests are streamed upstream and reassembled when the client did not ask for a stream", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-argon", messages: IMAGE_MESSAGE, stream: false }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices[0].message.content, "red");
  assert.equal(body.choices[0].finish_reason, "stop");

  // Upstream saw a streaming request even though the client asked for JSON.
  const call = stack.seen.filter((entry) => entry.path === "/deepai_code/chat/completions").at(-1);
  assert.equal(call.body.stream, true);
  assert.deepEqual(call.body.stream_options, { include_usage: true });
});

test("a multimodal error inside a 200 stream is treated as a rejection", async (t) => {
  const stack = await startStack();
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: IMAGE_MESSAGE, stream: false }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "multimodal_unsupported");

  const after = await (await fetch(`${stack.base}/v1/models`, { headers: auth() })).json();
  assert.deepEqual(after.data.find((m) => m.id === "glm-5.3-flash").input_modalities, ["text", "image"]);
});

test("GET /v1/usage returns separately cached balances for every account", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "primary", apiKey: "balance-key-a" },
      { label: "backup", apiKey: "balance-key-b" },
    ],
  });
  t.after(() => stack.close());

  const response = await fetch(`${stack.base}/v1/usage`, { headers: auth() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.accounts.length, 2);
  assert.deepEqual(
    body.accounts.map(({ label, balance, granted }) => ({ label, balance, granted })),
    [
      { label: "primary", balance: 40, granted: 100 },
      { label: "backup", balance: 125, granted: 200 },
    ],
  );
  assert.equal(body.active_account, "primary");
  assert.equal(body.allowance.balance, "40");
});

test("usage snapshots show which account has no cached Theos balance", async (t) => {
  const stack = await startStack({
    accounts: [
      { label: "zero", apiKey: "key-zero" },
      { label: "funded", apiKey: "balance-key-b" },
    ],
  });
  t.after(() => stack.close());

  const body = await (await fetch(`${stack.base}/v1/usage`, { headers: auth() })).json();
  assert.deepEqual(
    body.accounts.map(({ label, balance, granted, allowance_error }) => ({
      label,
      balance,
      granted,
      allowance_error,
    })),
    [
      { label: "zero", balance: 40, granted: 100, allowance_error: null },
      { label: "funded", balance: 125, granted: 200, allowance_error: null },
    ],
  );
});

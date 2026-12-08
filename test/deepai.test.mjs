import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  DeepAIClient,
  activeLaneVersion,
  normalizeCatalog,
  normalizeModelId,
  setActiveLaneVersion,
  setLaneChangeHandler,
} from "../src/deepai.mjs";

function jsonFetch(payload, { status = 200 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { impl, calls };
}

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
    },
    { id: "bad id", name: "Broken", reasoning: true, input: ["text"], contextWindow: 1, maxTokens: 1 },
    { id: "gpt-oss-120b", name: "GPT-OSS", reasoning: true, input: ["text"], contextWindow: 1, maxTokens: 1 },
  ],
  default: "glm-5.3-flash",
};

test("normalizeModelId accepts bare ids and the deepai/ prefix", () => {
  assert.equal(normalizeModelId("glm-5.3-flash"), "glm-5.3-flash");
  assert.equal(normalizeModelId("deepai/glm-5.3-flash"), "glm-5.3-flash");
  assert.equal(normalizeModelId("  claude-opus-5  "), "claude-opus-5");
  assert.equal(normalizeModelId("bad id"), null);
  assert.equal(normalizeModelId("../../etc/passwd"), null);
  assert.equal(normalizeModelId(undefined), null);
  assert.equal(normalizeModelId(""), null);
});

test("normalizeCatalog drops invalid and retired entries and keeps metadata", () => {
  const catalog = normalizeCatalog(CATALOG);
  assert.deepEqual(catalog.models.map((model) => model.id), ["glm-5.3-flash", "gpt-6-astra"]);
  const astra = catalog.models.find((model) => model.id === "gpt-6-astra");
  assert.equal(astra.api, "openai-responses");
  assert.equal(astra.premier, true);
  assert.equal(catalog.default, "glm-5.3-flash");
});

test("normalizeCatalog falls back to the first model for an unknown default", () => {
  const catalog = normalizeCatalog({ models: CATALOG.models, default: "does-not-exist" });
  assert.equal(catalog.default, "glm-5.3-flash");
});

test("normalizeCatalog rejects an empty catalog", () => {
  assert.throws(() => normalizeCatalog({ models: [] }), /empty model catalog/);
  assert.throws(() => normalizeCatalog({}), /empty model catalog/);
});

test("baseHeaders carries the DeepAI Code lane and optional key", () => {
  const client = new DeepAIClient({
    apiKey: "secret-key",
    machineId: "machine-abc",
    instanceId: "0123456789abcdef0123456789abcdef",
    fetchImpl: fetch,
  });
  const headers = client.baseHeaders();
  assert.equal(headers["X-DeepAI-Code-Theos"], String(activeLaneVersion()));
  assert.equal(headers["X-DeepAI-Code-Instance"], "0123456789abcdef0123456789abcdef");
  assert.equal(headers["X-DeepAI-Code-Machine"], undefined);
  assert.equal(headers["Api-Key"], "secret-key");
  assert.equal(client.baseHeaders({ withApiKey: false })["Api-Key"], undefined);
});

test("the Theos claim carries the machine digest but chat does not", () => {
  const client = new DeepAIClient({ apiKey: "secret-key", machineId: "machine-abc", fetchImpl: fetch });
  const digest = createHash("sha256").update("machine-abc").digest("hex");
  assert.equal(client.checkInHeaders()["X-DeepAI-Code-Machine"], digest);
  const disabled = new DeepAIClient({
    apiKey: "secret-key",
    machineId: "machine-abc",
    sendMachineHeader: false,
    fetchImpl: fetch,
  });
  assert.equal(disabled.checkInHeaders()["X-DeepAI-Code-Machine"], undefined);
});

test("anonymous requests omit the signed-in lane header", () => {
  const client = new DeepAIClient({ machineId: "machine-abc", fetchImpl: fetch });
  const headers = client.baseHeaders();
  assert.equal(headers["X-DeepAI-Code-Theos"], undefined);
  assert.equal(headers["Api-Key"], undefined);
  assert.equal(headers["X-DeepAI-Code-Machine"], undefined);
});

test("listModels sends the lane and key so the catalog stays reachable", async () => {
  const { impl, calls } = jsonFetch(CATALOG);
  const client = new DeepAIClient({ apiKey: "secret-key", machineId: "machine", fetchImpl: impl });
  const payload = await client.listModels();
  assert.equal(payload.models.length, 4);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/deepai_code\/models$/);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["Api-Key"], "secret-key");
  assert.equal(calls[0].init.headers["X-DeepAI-Code-Theos"], String(activeLaneVersion()));
});

test("listModels stays anonymous without a key", async () => {
  const { impl, calls } = jsonFetch(CATALOG);
  const client = new DeepAIClient({ fetchImpl: impl });
  await client.listModels();
  assert.equal(calls[0].init.headers["Api-Key"], undefined);
  assert.equal(calls[0].init.headers["X-DeepAI-Code-Theos"], undefined);
});

test("chatCompletions posts JSON with an affinity and API key", async () => {
  const { impl, calls } = jsonFetch({ ok: true });
  const client = new DeepAIClient({
    apiKey: "secret-key",
    machineId: "machine",
    fetchImpl: impl,
    baseUrl: "http://127.0.0.1:9999",
  });
  await client.chatCompletions(
    { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: false },
    { affinity: "thread:1" },
  );
  assert.equal(calls[0].url, "http://127.0.0.1:9999/deepai_code/chat/completions");
  assert.equal(calls[0].init.headers["Api-Key"], "secret-key");
  assert.equal(calls[0].init.headers["X-Session-Affinity"], "thread:1");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.body, JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: false }));
});

test("chatCompletions ignores an unsafe affinity value", async () => {
  const { impl, calls } = jsonFetch({ ok: true });
  const client = new DeepAIClient({ fetchImpl: impl, baseUrl: "http://127.0.0.1:9999" });
  await client.chatCompletions({}, { affinity: "bad header value\r\nInjected: yes" });
  assert.equal(calls[0].init.headers["X-Session-Affinity"], undefined);
});

test("ensureCheckIn fetches /theos once and reuses the nonce", async () => {
  const nonce = "a".repeat(32);
  const { impl, calls } = jsonFetch({ check_in: { nonce, seconds: 600 } });
  const client = new DeepAIClient({ apiKey: "secret-key", machineId: "machine", fetchImpl: impl });
  const first = await client.ensureCheckIn();
  assert.deepEqual(first, { nonce, seconds: 600 });
  const second = await client.ensureCheckIn();
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/deepai_code\/theos$/);
  assert.equal(calls[0].init.headers["X-DeepAI-Code-Check-In"], undefined);
  assert.match(client.checkInHeaders()["X-DeepAI-Code-Beacon"], /^v=[^;]+;up=\d+;pi=0$/);
});

test("ensureCheckIn does nothing anonymously", async () => {
  const { impl, calls } = jsonFetch({});
  const client = new DeepAIClient({ fetchImpl: impl });
  assert.equal(await client.ensureCheckIn(), null);
  assert.equal(calls.length, 0);
});

test("check_in_refused blocks further check-in attempts", async () => {
  let calls = 0;
  const impl = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        error: {
          message: "DeepAI Code has restarted its check-in too many times today. Try again tomorrow.",
          type: "check_in_refused",
          code: "check_in_refused",
        },
      }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  };
  const client = new DeepAIClient({ apiKey: "valid-key", fetchImpl: impl });
  await assert.rejects(client.getAllowance(), (error) => error.status === 403);
  assert.equal(await client.ensureCheckIn(), null);
  assert.equal(calls, 1);
});

test("ensureCheckIn swallows failures and backs off", async () => {
  let calls = 0;
  const impl = async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: "nope" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new DeepAIClient({ apiKey: "bad-key", fetchImpl: impl });
  assert.equal(await client.ensureCheckIn(), null);
  assert.equal(await client.ensureCheckIn(), null);
  assert.equal(calls, 1);
});

test("a retired lane is renegotiated and the request is replayed", async () => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), headers: { ...init.headers } });
    const lane = init.headers["X-DeepAI-Code-Theos"];
    if (String(url).endsWith("/deepai_code/models")) {
      // Probe: lane 5 is retired, lane 6 is current.
      return new Response(JSON.stringify({ models: [] }), { status: lane === "5" ? 426 : 200 });
    }
    if (lane === "5") {
      return new Response(
        JSON.stringify({
          error: { message: "This version of DeepAI Code is no longer supported.", type: "lane_version_unsupported", code: "lane_version_unsupported" },
        }),
        { status: 426, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ balance: "10" }), { status: 200 });
  };
  setActiveLaneVersion(5);
  const client = new DeepAIClient({ apiKey: "secret-key", fetchImpl: impl });
  const payload = await client.getAllowance();
  assert.equal(payload.balance, "10");
  assert.equal(activeLaneVersion(), 6);
  const probe = calls.find(
    (call) => call.url.endsWith("/deepai_code/models") && call.headers["X-DeepAI-Code-Theos"] === "6",
  );
  assert.ok(probe, "expected a probe with the new lane");
  const replays = calls.filter((call) => call.url.endsWith("/deepai_code/theos"));
  assert.equal(replays.length, 2);
  assert.equal(replays[0].headers["X-DeepAI-Code-Theos"], "5");
  assert.equal(replays[1].headers["X-DeepAI-Code-Theos"], "6");
  setActiveLaneVersion(5);
});

test("lane negotiation reports the discovered revision and gives up when none works", async () => {
  const seen = [];
  setLaneChangeHandler((lane) => seen.push(lane));
  setActiveLaneVersion(5);
  const current = new DeepAIClient({
    apiKey: "secret-key",
    fetchImpl: async (url, init) =>
      new Response("{}", { status: init.headers["X-DeepAI-Code-Theos"] === "9" ? 200 : 426 }),
  });
  assert.equal(await current.refreshLane(), 9);
  assert.deepEqual(seen, [9]);
  assert.equal(activeLaneVersion(), 9);

  const none = new DeepAIClient({
    apiKey: "secret-key",
    fetchImpl: async () => new Response("{}", { status: 426 }),
  });
  assert.equal(await none.refreshLane(), null);
  assert.deepEqual(seen, [9]);
  assert.equal(activeLaneVersion(), 9);

  setLaneChangeHandler(null);
  setActiveLaneVersion(5);
});

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  FALLBACK_MODELS,
  loadModelSnapshot,
  normalizeModelList,
  normalizeServerModel,
  ratePanelLines,
  saveModelSnapshot,
  theosRateLabel,
  toProviderModel,
} from "../src/models.js";

const SERVER_MODEL = {
  id: "gpt-6.1-sol",
  object: "model",
  owned_by: "deepai",
  name: "GPT-6.1 Sol",
  context_window: 1048576,
  max_tokens: 128000,
  reasoning: true,
  input_modalities: ["text", "image"],
  tier: "frontier",
  premier: true,
  theos_per_request: "10",
};

test("normalizes a deepai2api model into the plugin shape", () => {
  const model = normalizeServerModel(SERVER_MODEL);
  assert.equal(model.id, "gpt-6.1-sol");
  assert.equal(model.theosPerRequest, 10);
  assert.equal(model.tier, "frontier");
  assert.equal(model.contextWindow, 1048576);
  assert.deepEqual(model.input, ["text", "image"]);
});

test("unmetered models keep a zero Theos rate", () => {
  const model = normalizeServerModel({
    ...SERVER_MODEL,
    id: "glm-5.3-flash",
    tier: "unmetered",
    premier: false,
    theos_per_request: "0",
  });
  assert.equal(model.theosPerRequest, 0);
  assert.equal(theosRateLabel(model), "0 Theos");
});

test("invalid and duplicate rows are dropped", () => {
  const models = normalizeModelList([
    SERVER_MODEL,
    SERVER_MODEL,
    { id: "bad id" },
    null,
  ]);
  assert.equal(models.length, 1);
});

test("maps to an OMP provider model with rate metadata and responses API", () => {
  const model = normalizeServerModel({ ...SERVER_MODEL, api: "openai-responses" });
  const provider = toProviderModel(model);
  assert.equal(provider.id, "gpt-6.1-sol");
  assert.equal(provider.api, "openai-responses");
  assert.equal(provider.creditRate, 10);
  assert.equal(provider.theosPerRequest, 10);
  assert.equal(provider.tier, "frontier");
  assert.deepEqual(provider.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(provider.compat && provider.compat.supportsDeveloperRole, false);
});

test("rate panel sorts frontier models by price and lists unmetered models", () => {
  const models = normalizeModelList([
    SERVER_MODEL,
    { ...SERVER_MODEL, id: "glm-5.3", name: "GLM 5.3", theos_per_request: "3" },
    { ...SERVER_MODEL, id: "glm-5.3-flash", name: "GLM 5.3 Flash", tier: "unmetered", premier: false, theos_per_request: "0" },
  ]);
  const lines = ratePanelLines(models);
  const text = lines.join("\n");
  assert.match(text, /FRONTIER/);
  assert.match(text, /glm-5\.3\s+~3 Theos\/req/);
  assert.match(text, /gpt-6\.1-sol\s+~10 Theos\/req/);
  assert.match(text, /UNMETERED/);
  assert.match(text, /GLM 5\.3 Flash/);
  assert.ok(lines.findIndex((line) => line.includes("~3 Theos")) < lines.findIndex((line) => line.includes("~10 Theos")));
});

test("model snapshots round-trip through disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "deepai-plugin-models-"));
  const path = join(dir, "models.json");
  assert.equal(loadModelSnapshot(path), null);
  assert.equal(saveModelSnapshot(path, FALLBACK_MODELS.slice(0, 2)), true);
  const loaded = loadModelSnapshot(path);
  assert.deepEqual(loaded.map((model) => model.id), FALLBACK_MODELS.slice(0, 2).map((model) => model.id));
});

test("fallback catalog never advertises image input", async () => {
  const { FALLBACK_MODELS } = await import("../src/models.js");
  const models = FALLBACK_MODELS;
  assert.ok(models.length > 0);
  for (const model of models) {
    assert.deepEqual(model.input, ["text"], `${model.id} claims multimodal input`);
  }
});

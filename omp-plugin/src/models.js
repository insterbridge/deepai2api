import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Fallback rows use DeepAI's current public catalog. They keep the provider
 * usable before the first live discovery and when deepai2api is briefly down.
 * Live `/v1/models` values always replace these.
 */
export const FALLBACK_MODELS = [
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "mimo-2.6-flash", name: "MiMo 2.6 Flash", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "solar-mini-4", name: "Solar Mini 4", contextWindow: 524288, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 1048576, maxTokens: 128000, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "mimo-2.6-pro", name: "MiMo 2.6 Pro", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "crouton-alpha", name: "Crouton Alpha", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "glyph-cluster", name: "Glyph Cluster", contextWindow: 256000, maxTokens: 131072, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "deepai-cyber", name: "DeepAI Cyber", contextWindow: 65536, maxTokens: 8192, reasoning: true, input: ["text"], tier: "unmetered", premier: false, theosPerRequest: 0 },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", contextWindow: 1048576, maxTokens: 128000, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 10 },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 10 },
  { id: "glm-5.3", name: "GLM 5.3", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 3 },
  { id: "kimi-k3", name: "Kimi K3", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 3 },
  { id: "muse-spark-1.3", name: "Muse Spark 1.3", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 6 },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1000000, maxTokens: 64000, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 15 },
  { id: "muse-wonder", name: "Muse Wonder", contextWindow: 1048576, maxTokens: 131072, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 15 },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1", contextWindow: 1000000, maxTokens: 64000, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 25 },
  { id: "gpt-6-astra", name: "GPT-6 Astra", contextWindow: 1048576, maxTokens: 128000, reasoning: true, input: ["text"], tier: "frontier", premier: true, theosPerRequest: 50, api: "openai-responses" },
];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const DEFAULT_CONTEXT = 131_072;
const DEFAULT_MAX_TOKENS = 8_192;
const MODEL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * DeepAI Code's openai-completions dialect: no developer role, max_tokens,
 * reasoning_effort, separate system messages. Values left unset use OMP's
 * OpenAI-compatible defaults.
 */
export const DEEPAI_COMPAT = {
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStore: false,
  maxTokensField: "max_tokens",
  supportsMultipleSystemMessages: true,
  supportsReasoningEffort: true,
  reasoningDisableMode: "none-effort",
  thinkingFormat: "openai",
};

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function parseTheos(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function normalizeServerModel(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !MODEL_ID.test(raw.id)) return null;
  const input = Array.isArray(raw.input_modalities)
    ? raw.input_modalities.filter((item) => item === "text" || item === "image")
    : ["text"];
  if (!input.includes("text")) input.unshift("text");
  const theosPerRequest = parseTheos(raw.theos_per_request);
  const premier = raw.premier === true;
  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id,
    contextWindow: finiteNumber(raw.context_window, DEFAULT_CONTEXT),
    maxTokens: finiteNumber(raw.max_tokens, DEFAULT_MAX_TOKENS),
    reasoning: raw.reasoning === true,
    input,
    tier: raw.tier === "frontier" || premier ? "frontier" : "unmetered",
    premier,
    theosPerRequest,
    ...(raw.api === "openai-responses" ? { api: "openai-responses" } : {}),
  };
}

export function normalizeModelList(rawModels) {
  const seen = new Set();
  const models = [];
  for (const raw of Array.isArray(rawModels) ? rawModels : []) {
    const model = normalizeServerModel(raw);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export function loadModelSnapshot(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const models = normalizeModelList(parsed);
    return models.length ? models : null;
  } catch {
    return null;
  }
}

export function saveModelSnapshot(path, models) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    return true;
  } catch {
    return false;
  }
}

export function toProviderModel(model) {
  const providerModel = {
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    input: model.input,
    cost: ZERO_COST,
    contextWindow: model.contextWindow || DEFAULT_CONTEXT,
    maxTokens: model.maxTokens || DEFAULT_MAX_TOKENS,
    compat: DEEPAI_COMPAT,
    // OMP ignores unknown model fields, but provider UIs and this plugin's
    // rates panel can read the numeric Theos rate.
    creditRate: model.theosPerRequest ?? (model.tier === "frontier" ? undefined : 0),
    theosPerRequest: model.theosPerRequest,
    tier: model.tier,
    premier: model.premier,
  };
  if (model.reasoning) providerModel.thinkingLevelMap = { off: "none" };
  if (model.api === "openai-responses") providerModel.api = "openai-responses";
  return providerModel;
}

export function theosRateLabel(model) {
  if (model.theosPerRequest === 0) return "0 Theos";
  if (typeof model.theosPerRequest === "number") return `~${model.theosPerRequest} Theos/req`;
  return model.tier === "frontier" ? "Theos" : "0 Theos";
}

export function ratePanelLines(models) {
  const frontier = models.filter((model) => model.tier === "frontier");
  const unmetered = models.filter((model) => model.tier !== "frontier");
  const byRate = (left, right) =>
    (left.theosPerRequest ?? Number.POSITIVE_INFINITY) - (right.theosPerRequest ?? Number.POSITIVE_INFINITY) ||
    left.name.localeCompare(right.name);
  const lines = [];
  if (frontier.length) {
    lines.push("FRONTIER — typical Theos per request (actual depends on tokens)");
    for (const model of [...frontier].sort(byRate)) {
      const id = model.id.padEnd(20);
      const rate = theosRateLabel(model);
      lines.push(`  ${id} ${rate}${model.api === "openai-responses" ? "  · responses API" : ""}`);
    }
  }
  if (unmetered.length) {
    if (lines.length) lines.push("");
    lines.push("UNMETERED — 0 Theos on every account");
    for (const model of [...unmetered].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`  ${model.id.padEnd(20)} ${model.name}`);
    }
  }
  return lines;
}

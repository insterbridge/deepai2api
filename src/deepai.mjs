import { randomBytes, createHash } from "node:crypto";

import { PRODUCTION_BASE_URL } from "./config.mjs";
import { machineHeaderValue } from "./machine.mjs";

/**
 * The signed-in billing lane. DeepAI accepts exactly one lane revision at a
 * time and retires older ones with `426 lane_version_unsupported`: lane 5 was
 * retired by 2026-11-20 and lane 7 is current (observed). A retired lane is
 * re-negotiated automatically (see {@link DeepAIClient.negotiateLane}).
 */
export const LANE_VERSION = 7;
/** Highest lane revision this client probes after DeepAI retires the current one. */
export const LANE_VERSION_MAX = 24;

let activeLane = LANE_VERSION;
let laneChangeHandler = null;
let laneNegotiation = null;

export function activeLaneVersion() {
  return activeLane;
}

export function setActiveLaneVersion(value) {
  const lane = Number(value);
  if (!Number.isInteger(lane) || lane < 1 || lane > LANE_VERSION_MAX) return false;
  activeLane = lane;
  return true;
}

/** Notified once per discovered lane revision; the server persists it. */
export function setLaneChangeHandler(handler) {
  laneChangeHandler = typeof handler === "function" ? handler : null;
}

/** The desktop build whose model-transport protocol this client mirrors. */
export const LANE_APP_VERSION = "0.3.20";
export const DEFAULT_MODEL = "glm-5.3-flash";

/** Used when the catalog endpoint is unreachable; mirrors the desktop app's bundled fallback. */
export const FALLBACK_CATALOG = Object.freeze({
  models: Object.freeze([
    Object.freeze({
      id: DEFAULT_MODEL,
      name: "GLM 5.3 Flash",
      reasoning: true,
      input: Object.freeze(["text", "image"]),
      contextWindow: 1048576,
      maxTokens: 131072,
      premier: false,
    }),
  ]),
  default: DEFAULT_MODEL,
});

export class UpstreamError extends Error {
  constructor(message, { status = 0, body = null, cause } = {}) {
    super(message, { cause });
    this.name = "UpstreamError";
    this.status = status;
    this.body = body;
  }
}

const CHECK_IN_HEADER = "X-DeepAI-Code-Check-In";
const BEACON_HEADER = "X-DeepAI-Code-Beacon";

function readCheckIn(payload) {
  const value = payload?.check_in;
  if (!value || typeof value.nonce !== "string" || !/^[0-9a-f]{32}$/.test(value.nonce)) return null;
  if (typeof value.seconds !== "number" || !Number.isFinite(value.seconds) || value.seconds <= 0) return null;
  return { nonce: value.nonce, seconds: value.seconds };
}

function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms.`)), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readErrorBody(response) {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function isValidModelId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

/** Accept bare ids and the desktop app's `deepai/<id>` selection form. */
export function normalizeModelId(value) {
  if (typeof value !== "string") return null;
  let id = value.trim();
  if (id.startsWith("deepai/")) id = id.slice("deepai/".length);
  return isValidModelId(id) ? id : null;
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { id, name } = raw;
  if (!isValidModelId(id) || typeof name !== "string" || !name.trim()) return null;
  const input = Array.isArray(raw.input) ? raw.input.filter((item) => item === "text" || item === "image") : ["text"];
  if (!input.includes("text")) input.unshift("text");
  const model = {
    id,
    name: name.trim().slice(0, 120),
    reasoning: raw.reasoning === true,
    input,
    contextWindow: Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0 ? raw.contextWindow : 0,
    maxTokens: Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0 ? raw.maxTokens : 0,
    premier: raw.premier === true,
  };
  if (raw.api === "openai-responses") model.api = "openai-responses";
  if (typeof raw.theosPerRequest === "string" && /^\d+(?:\.\d+)?$/.test(raw.theosPerRequest)) {
    model.theosPerRequest = raw.theosPerRequest;
  }
  return model;
}

export function normalizeCatalog(payload) {
  const list = payload?.models;
  if (!Array.isArray(list) || list.length === 0) throw new Error("DeepAI returned an empty model catalog.");
  const seen = new Set();
  const models = [];
  for (const raw of list) {
    const model = normalizeModel(raw);
    if (!model || seen.has(model.id) || model.id === "gpt-oss-120b") continue;
    seen.add(model.id);
    models.push(model);
  }
  if (models.length === 0) throw new Error("DeepAI returned no usable models.");
  const requested = typeof payload.default === "string" ? payload.default : "";
  const defaultModel = models.some((model) => model.id === requested) ? requested : models[0].id;
  return { models, default: defaultModel };
}

export class DeepAIClient {
  constructor({
    apiKey = "",
    baseUrl = PRODUCTION_BASE_URL,
    machineId = "",
    // /deepai_code/theos requires X-DeepAI-Code-Machine (403 machine_required
    // without it) before it grants the daily allowance. Chat rejects that
    // header unless the body carries a system message, so the machine header
    // is sent only on the Theos claim, never on chat or model traffic.
    sendMachineHeader = true,
    instanceId,
    fetchImpl = globalThis.fetch,
    appVersion = LANE_APP_VERSION,
  } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.machineId = machineId;
    this.sendMachineHeader = sendMachineHeader !== false;
    this.instanceId = instanceId ?? randomBytes(16).toString("hex");
    this.fetch = fetchImpl;
    this.appVersion = appVersion;
    this.startedAt = Date.now();
    this.checkIn = null;
    this.checkInAt = 0;
    this.checkInFailedAt = 0;
    this.checkInBlockedUntil = 0;
  }

  baseHeaders({ withApiKey = true } = {}) {
    // The DeepAI Code lane header opts into the signed-in billing lane. Anonymous
    // requests must omit it: the free legacy path rejects lane traffic with
    // auth_required even for free models.
    const headers = { "X-DeepAI-Code-Instance": this.instanceId };
    if (this.apiKey) {
      headers["X-DeepAI-Code-Theos"] = String(activeLaneVersion());
      if (withApiKey) headers["Api-Key"] = this.apiKey;
    }
    return headers;
  }

  /**
   * DeepAI serves exactly one lane revision and answers every other value with
   * `426 lane_version_unsupported`. Probe the catalog (side-effect free) for a
   * revision it accepts; the first answer that is not 426 means the header
   * itself is fine.
   */
  async refreshLane({ signal } = {}) {
    // Anonymous traffic omits the lane header entirely, so there is nothing to
    // renegotiate.
    if (laneNegotiation || !this.apiKey) return laneNegotiation;
    laneNegotiation = (async () => {
      const current = activeLaneVersion();
      const candidates = [];
      for (let lane = current + 1; lane <= LANE_VERSION_MAX; lane += 1) candidates.push(lane);
      for (let lane = current - 1; lane >= 1; lane -= 1) candidates.push(lane);
      for (const lane of candidates) {
        let status;
        try {
          status = await this.#probeLane(lane, signal);
        } catch {
          return null;
        }
        if (status === 426) continue;
        if (!setActiveLaneVersion(lane)) return null;
        laneChangeHandler?.(lane);
        return lane;
      }
      return null;
    })().finally(() => {
      laneNegotiation = null;
    });
    return laneNegotiation;
  }

  async #probeLane(lane, signal) {
    const response = await this.fetch(`${this.baseUrl}/deepai_code/models`, {
      method: "GET",
      headers: {
        "X-DeepAI-Code-Instance": this.instanceId,
        "X-DeepAI-Code-Theos": String(lane),
        ...(this.apiKey ? { "Api-Key": this.apiKey } : {}),
      },
      redirect: "error",
      signal,
    });
    await response.text().catch(() => "");
    return response.status;
  }

  checkInHeaders() {
    const headers = { ...this.baseHeaders() };
    if (this.sendMachineHeader && this.machineId) {
      headers["X-DeepAI-Code-Machine"] = machineHeaderValue(this.machineId);
    }
    if (this.checkIn) headers[CHECK_IN_HEADER] = this.checkIn.nonce;
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    headers[BEACON_HEADER] = `v=${this.appVersion};up=${uptimeSeconds};pi=0`;
    return headers;
  }

  async jsonRequest(
    path,
    { method = "GET", body, signal, timeoutMs = 10_000, headers = {}, withApiKey = true, retryLane = true } = {},
  ) {
    const combined = combineSignals(signal, timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...this.baseHeaders({ withApiKey }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          // A function defers header construction so a lane retry rebuilds it
          // with the negotiated revision instead of replaying the retired one.
          ...(typeof headers === "function" ? headers() : headers),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: combined.signal,
      });
      if (!response.ok) {
        const failure = new UpstreamError(`DeepAI request failed with HTTP ${response.status}.`, {
          status: response.status,
          body: await readErrorBody(response),
        });
        // A retired lane breaks every endpoint at once; find the replacement
        // and replay this request on it.
        if (failure.status === 426 && retryLane && this.apiKey) {
          const lane = await this.refreshLane({ signal }).catch(() => null);
          if (lane) return this.jsonRequest(path, { method, body, signal, timeoutMs, headers, withApiKey, retryLane: false });
        }
        throw failure;
      }
      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new UpstreamError("DeepAI returned invalid JSON.", { status: response.status });
      }
    } finally {
      combined.cleanup();
    }
  }

  async listModels({ signal } = {}) {
    // Lane 5 requires the API key on the catalog endpoint; lane 4 did not.
    // Anonymous clients keep omitting it and read the public catalog.
    return this.jsonRequest("/deepai_code/models", {
      signal,
      timeoutMs: 10_000,
    });
  }

  async chatCompletions(body, { signal, affinity } = {}) {
    return this.postJson("/deepai_code/chat/completions", body, { signal, affinity });
  }

  async responses(body, { signal, affinity } = {}) {
    return this.postJson("/deepai_code/responses", body, { signal, affinity });
  }

  async postJson(path, body, { signal, affinity } = {}) {
    const headers = { ...this.baseHeaders(), "Content-Type": "application/json" };
    if (affinity && /^[A-Za-z0-9._:-]{1,256}$/.test(affinity)) headers["X-Session-Affinity"] = affinity;
    return this.fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  }

  async getUsageSummary({ signal } = {}) {
    return this.jsonRequest("/get_usage_summary", { signal, timeoutMs: 10_000 });
  }

  async getAllowance({ signal } = {}) {
    try {
      const payload = await this.jsonRequest("/deepai_code/theos", {
        signal,
        timeoutMs: 10_000,
        headers: () => this.checkInHeaders(),
      });
      const next = readCheckIn(payload);
      if (next) {
        this.checkIn = next;
        this.checkInAt = Date.now();
      }
      return payload;
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 403 && error.body?.error?.code === "check_in_refused") {
        // DeepAI limits how often a code install may restart its check-in.
        this.checkInFailedAt = Date.now();
        this.checkInBlockedUntil = Date.now() + 6 * 60 * 60 * 1000;
      }
      throw error;
    }
  }

  /**
   * The desktop app refreshes the daily allowance before authenticated turns.
   * Failures are non-fatal: anonymous/free traffic keeps working without it.
   */
  async ensureCheckIn({ signal } = {}) {
    if (!this.apiKey) return null;
    const now = Date.now();
    if (now < this.checkInBlockedUntil) return this.checkIn;
    if (this.checkIn && now - this.checkInAt < (this.checkIn.seconds * 1000) / 2) return this.checkIn;
    if (now - this.checkInFailedAt < 30_000) return this.checkIn;
    try {
      const payload = await this.getAllowance({ signal });
      const next = readCheckIn(payload);
      if (next) {
        this.checkIn = next;
        this.checkInAt = Date.now();
      } else {
        this.checkInFailedAt = Date.now();
      }
      return this.checkIn;
    } catch {
      this.checkInFailedAt = Date.now();
      return this.checkIn;
    }
  }
}

/** Debug helper: identifies a key without exposing it. */
export function fingerprintApiKey(apiKey) {
  if (!apiKey) return null;
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
}

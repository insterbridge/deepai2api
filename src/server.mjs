import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";

import { AccountPool } from "./accounts.mjs";
import { configDir } from "./config.mjs";
import {
  FALLBACK_CATALOG,
  normalizeCatalog,
  normalizeModelId,
  setActiveLaneVersion,
  setLaneChangeHandler,
} from "./deepai.mjs";
import { UsageCache } from "./usage-cache.mjs";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_CATALOG_TTL_MS = 60_000;
const ACCOUNT_CACHE_TTL_MS = 60_000;
const ALLOWANCE_CACHE_TTL_MS = 5 * 60_000;
const ALLOWANCE_FORCE_MIN_MS = 60_000;
const CHECK_IN_BLOCK_MS = 6 * 60 * 60_000;

class HttpError extends Error {
  constructor(status, message, { type = "invalid_request_error", code = null, param = null, headers = {} } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
    this.headers = headers;
  }
}

function cacheableAllowance(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { check_in, ...rest } = value;
  return rest;
}

function errorBody(message, { type = "invalid_request_error", code = null, param = null } = {}) {
  return { error: { message, type, ...(code ? { code } : {}), ...(param ? { param } : {}) } };
}

function setCors(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "authorization, content-type, x-api-key, x-session-affinity, openai-organization, openai-project",
  );
  response.setHeader(
    "Access-Control-Expose-Headers",
    "retry-after, x-request-id, x-deepai2api-catalog, x-deepai2api-account, x-deepai2api-strategy",
  );
  response.setHeader("Access-Control-Max-Age", "86400");
}

function sendJson(response, status, payload, headers = {}) {
  if (response.headersSent || response.destroyed) {
    response.end();
    return;
  }
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

function sendError(response, status, message, options = {}) {
  sendJson(response, status, errorBody(message, options), options.headers);
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function readUpstreamFailure(upstream) {
  let text = "";
  try {
    text = await upstream.text();
  } catch {
    // An unreadable error body is still an upstream failure.
  }
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return {
    status: upstream.status,
    retryAfter: upstream.headers.get("retry-after"),
    body,
    text,
  };
}

function sendUpstreamFailure(response, failure, accountLabel = null) {
  const headers = { "Cache-Control": "no-store" };
  if (accountLabel) headers["X-DeepAI2API-Account"] = accountLabel;
  if (failure.retryAfter) headers["Retry-After"] = failure.retryAfter;
  let payload = failure.body;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    const message =
      typeof payload === "string" && payload.trim()
        ? payload.trim()
        : `DeepAI request failed with HTTP ${failure.status}.`;
    payload = errorBody(message, { type: "upstream_error", code: "upstream_error" });
  }
  sendJson(response, failure.status, payload, headers);
}

/**
 * Turn an SSE chat-completions stream into one OpenAI chat.completion object.
 * Used when a request had to be streamed upstream (images) but the caller asked
 * for a single JSON response.
 */
export function collectSseCompletion(text, model, headers = {}) {
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let usage = null;
  let id = null;
  let upstreamError = null;
  let created = Math.floor(Date.now() / 1000);
  const reasoningDetails = [];
  const toolCalls = [];

  for (const line of String(text).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    if (chunk.error) {
      upstreamError = chunk.error;
      continue;
    }
    if (chunk.id && !id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (typeof chunk.created === "number") created = chunk.created;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning;
    if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...delta.reasoning_details);
    if (Array.isArray(delta.tool_calls)) toolCalls.push(...delta.tool_calls);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  const message = { role: "assistant", content: content || null, refusal: null };
  if (reasoning) message.reasoning = reasoning;
  if (reasoningDetails.length) message.reasoning_details = reasoningDetails;
  if (toolCalls.length) message.tool_calls = toolCalls;

  if (upstreamError) {
    const message =
      typeof upstreamError.message === "string" ? upstreamError.message : "DeepAI reported an error.";
    return errorBody(message, {
      type: "upstream_error",
      code: typeof upstreamError.code === "string" ? upstreamError.code : "upstream_error",
    });
  }

  return {
    id: id ?? `chatcmpl-${created}`,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
    ...(headers["Retry-After"] ? {} : {}),
  };
}

function tokensEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readProvidedToken(request) {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  const apiKey = request.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
  return null;
}

async function readBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Request body is too large.");
      error.code = "PAYLOAD_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJsonObject(buffer, label = "Request body") {
  if (buffer.length === 0) throw new HttpError(400, `${label} is empty.`);
  let value;
  try {
    value = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new HttpError(400, `${label} is not valid JSON.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `${label} must be a JSON object.`);
  }
  return value;
}

function mapModel(model, created, { textOnly = false } = {}) {
  const input = textOnly ? model.input.filter((item) => item !== "image") : model.input;
  return {
    id: model.id,
    object: "model",
    created,
    owned_by: "deepai",
    name: model.name,
    context_window: model.contextWindow,
    max_tokens: model.maxTokens,
    reasoning: model.reasoning,
    input_modalities: input.length > 0 ? input : ["text"],
    tier: model.premier ? "frontier" : "unmetered",
    premier: model.premier,
    ...(model.api ? { api: model.api } : {}),
    ...(model.theosPerRequest ? { theos_per_request: model.theosPerRequest } : {}),
  };
}

function bodyHasImagePart(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (messages) {
    for (const message of messages) {
      const content = message?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === "object" && part.type === "image_url") return true;
      }
    }
  }
  const input = body?.input;
  if (Array.isArray(input)) {
    for (const item of input) {
      const content = item?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === "object" && (part.type === "input_image" || part.type === "image_url")) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasSystemMessage(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => message?.role === "system" || message?.role === "developer");
}

export function ensureSystemMessage(body) {
  if (body?.messages == null || !Array.isArray(body.messages) || hasSystemMessage(body)) return false;
  body.messages = [{ role: "system", content: "You are a helpful assistant." }, ...body.messages];
  return true;
}

function isInstallShapeRejection(failure) {
  if (failure?.status !== 400) return false;
  const body = failure.body;
  const message =
    (typeof body === "object" && body && (body.error?.message ?? body.message)) ||
    (typeof body === "string" ? body : "");
  return /not one DeepAI Code sends/i.test(String(message ?? ""));
}

/**
 * DeepAI advertises image inputs but its Code lane rejects every image part.
 * Its error text is generic ("The model provider rejected this request"), so
 * an image-bearing 400 must be treated as multimodal-unsupported. Streaming
 * requests are included: vLLM fails before emitting tokens.
 */
const MULTIMODAL_MESSAGE = /multimodal|--enable-multimodal|image.*not (?:enabled|supported)/i;

/** Find an error object inside an SSE body, if the stream reported one. */
export function findStreamError(text) {
  for (const line of String(text ?? "").split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      if (chunk && typeof chunk === "object" && chunk.error) return chunk.error;
    } catch {
      // Not a JSON chunk.
    }
  }
  return null;
}

export function isMultimodalRejection(failure) {
  if (!failure || !failure.hadImage) return false;
  if (failure.status === 400 || failure.status === 422) return true;
  const message = failure.body?.error?.message ?? failure.body?.message ?? "";
  return MULTIMODAL_MESSAGE.test(String(message));
}

export function createApiServer({
  client,
  pool,
  token = "",
  version = "0.1.0",
  logger = console,
  catalogTtlMs = DEFAULT_CATALOG_TTL_MS,
  usageCachePath = join(configDir(), "usage-cache.json"),
  idleExitMs = 0,
  onIdle = null,
  activation = null,
  multimodal = null,
} = {}) {
  const accountPool = pool ?? (client ? AccountPool.fromClient(client) : null);
  if (!accountPool) throw new TypeError("createApiServer requires a DeepAI client or account pool.");
  const catalogClient = accountPool.catalogClient;
  if (!catalogClient || typeof catalogClient.chatCompletions !== "function" || typeof catalogClient.responses !== "function") {
    throw new TypeError("client must provide chatCompletions() and responses().");
  }

  const catalogState = { data: null, at: 0, source: "none", promise: null, lastError: null };
  const usageCache = new UsageCache(usageCachePath);
  // A refused check-in persists across restarts. Carry the backoff into every
  // client so the first turn after a restart does not immediately retry /theos.
  const cachedBlock = usageCache.get().theosBlockedUntil;
  accountPool.applyCheckInBlock(cachedBlock);
  // A negotiated lane revision must survive restarts: DeepAI only serves the
  // current revision, so starting from a retired one would fail on first use.
  const cachedLane = usageCache.get().lane;
  if (Number.isInteger(cachedLane)) setActiveLaneVersion(cachedLane);
  setLaneChangeHandler((lane) => {
    usageCache.patch({ lane });
    logger.info?.(`[deepai2api] DeepAI Code lane updated to ${lane}.`);
  });

  // The catalog's image claims are trusted — the desktop app sends
  // `image_url` parts and DeepAI accepts them. A model is only downgraded to
  // text-only after this proxy observes an actual multimodal rejection, and
  // that observation is remembered (and, when it succeeds again, cleared).
  //
  // Modes: default (trust the catalog), `--multimodal` (same, ignores denials),
  // `--no-multimodal` (always text-only).
  // Image support is a property of the DeepAI account (its backend), not of the
  // model, so the catalog claim is advertised as-is. `--no-multimodal` strips it
  // for clients that must never send images.
  const imagesStripped = multimodal === false;

  function modelIsTextOnly() {
    return imagesStripped;
  }

  async function getCatalog() {
    const now = Date.now();
    if (catalogState.data && now - catalogState.at < catalogTtlMs) return catalogState;
    if (!catalogState.promise) {
      catalogState.promise = catalogClient
        .listModels()
        .then((payload) => {
          catalogState.data = normalizeCatalog(payload);
          catalogState.at = Date.now();
          catalogState.source = "live";
          catalogState.lastError = null;
        })
        .catch((error) => {
          catalogState.lastError = error?.message ?? String(error);
          if (!catalogState.data) {
            catalogState.data = FALLBACK_CATALOG;
            catalogState.at = Date.now();
            catalogState.source = "fallback";
          } else {
            catalogState.source = "stale";
          }
        })
        .finally(() => {
          catalogState.promise = null;
        });
    }
    await catalogState.promise;
    return catalogState;
  }

  async function handleModels(request, response) {
    const catalog = await getCatalog();
    const created = Math.floor((catalog.at || Date.now()) / 1000);
    sendJson(
      response,
      200,
      {
        object: "list",
        data: catalog.data.models.map((model) =>
          mapModel(model, created, { textOnly: modelIsTextOnly(model.id) }),
        ),
        default_model: catalog.data.default,
      },
      { "x-deepai2api-catalog": catalog.source },
    );
  }

  async function handleModel(request, response, id) {
    const catalog = await getCatalog();
    const model = catalog.data.models.find((entry) => entry.id === id);
    if (!model) {
      throw new HttpError(404, `The model '${id}' does not exist.`, { code: "model_not_found", param: "model" });
    }
    sendJson(
      response,
      200,
      mapModel(model, Math.floor((catalog.at || Date.now()) / 1000), {
        textOnly: modelIsTextOnly(model.id),
      }),
      { "x-deepai2api-catalog": catalog.source },
    );
  }

  async function handleCompletion(request, response, { responsesApi }) {
    const body = parseJsonObject(await readBody(request));
    // Use an already-known catalog immediately. A chat turn must not wait for
    // a model-list refresh; kick off the refresh in the background instead.
    let catalog = catalogState.data;
    if (!catalog) {
      catalog = (await getCatalog()).data;
    } else if (Date.now() - catalogState.at >= catalogTtlMs) {
      void getCatalog().catch(() => {});
    }
    const requested = normalizeModelId(body.model);
    if (body.model !== undefined && requested === null) {
      throw new HttpError(400, "Invalid model id.", { code: "invalid_model", param: "model" });
    }
    const affinity = request.headers["x-session-affinity"];
    const affinityValue =
      typeof affinity === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(affinity) ? affinity : undefined;
    if (affinityValue && !body.prompt_cache_key) body.prompt_cache_key = affinityValue;
    const modelId = requested ?? catalog.default;
    body.model = modelId;
    const known = catalog.models.find((model) => model.id === modelId);

    if (!responsesApi && known?.api === "openai-responses") {
      throw new HttpError(
        400,
        `The model '${modelId}' requires the Responses API. Send this request to /v1/responses instead.`,
        { code: "model_endpoint_mismatch", param: "model" },
      );
    }
    if (responsesApi && known && known.api !== "openai-responses") {
      throw new HttpError(
        400,
        `The model '${modelId}' is served by the Chat Completions API. Send this request to /v1/chat/completions instead.`,
        { code: "model_endpoint_mismatch", param: "model" },
      );
    }

    // Some accounts reject chat bodies without a system/developer message as
    // "not one DeepAI Code sends"; a neutral system message satisfies that
    // check without changing the request's intent.
    if (!responsesApi) ensureSystemMessage(body);

    // Already observed rejecting images: fail fast instead of re-sending an
    // image part DeepAI will refuse again.
    if (imagesStripped && bodyHasImagePart(body)) {
      throw new HttpError(
        400,
        `Image input is disabled on this server (--no-multimodal). Remove the image and retry.`,
        { code: "multimodal_unsupported", param: "messages" },
      );
    }

    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) controller.abort();
    });
    if (response.destroyed) return;

    const requestHasImage = bodyHasImagePart(body);
    // DeepAI rejects image parts on non-streaming requests with a generic
    // "model provider rejected this request" 400; the same body with
    // stream:true succeeds. Image turns are therefore always streamed upstream
    // and, when the caller did not ask for a stream, the SSE is re-assembled
    // into one JSON completion.
    const clientWantsStream = body.stream === true;
    const upstreamStream = clientWantsStream || requestHasImage;
    if (upstreamStream) {
      body.stream = true;
      body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
    } else {
      body.stream = false;
    }
    const attempts = accountPool.attempts({ needsVision: requestHasImage });
    let upstream = null;
    let selected = null;
    let failure = null;
    let laneRetried = false;

    for (let index = 0; index < attempts.length; index += 1) {
      const entry = attempts[index];
      if (controller.signal.aborted) return;
      accountPool.markAttempt(entry);
      if (entry.client.apiKey) {
        await entry.client.ensureCheckIn({ signal: controller.signal }).catch(() => {});
      }
      if (controller.signal.aborted) return;

      let candidate;
      try {
        candidate = responsesApi
          ? await entry.client.responses(body, { signal: controller.signal, affinity: affinityValue })
          : await entry.client.chatCompletions(body, { signal: controller.signal, affinity: affinityValue });
      } catch (error) {
        if (controller.signal.aborted) return;
        failure = { network: true, message: error?.message ?? "network error", status: 0 };
        accountPool.markFailure(entry, failure);
        continue;
      }

      if (candidate.ok) {
        // A 200 SSE can still carry an error chunk (DeepAI reports multimodal
        // refusals that way). Inspect the first events before committing.
        if (requestHasImage && body.stream === true) {
          const clone = candidate.clone();
          const text = await clone.text().catch(() => "");
          const streamError = findStreamError(text);
          if (streamError && MULTIMODAL_MESSAGE.test(String(streamError.message ?? ""))) {
            accountPool.markVision(entry, false);
            failure = {
              status: 400,
              hadImage: true,
              multimodal: true,
              body: { error: streamError },
              text: "",
            };
            // Another account may be routed to a multimodal-capable backend.
            if (index + 1 < attempts.length) continue;
            break;
          }
        }
        accountPool.markSuccess(entry);
        if (requestHasImage) accountPool.markVision(entry, true);
        upstream = candidate;
        selected = entry;
        break;
      }

      failure = await readUpstreamFailure(candidate);
      failure.hadImage = requestHasImage;
      // DeepAI retired the lane revision we send: negotiate a replacement and
      // retry once on the same account, since every account is affected.
      if (failure.status === 426 && !laneRetried) {
        const lane = await entry.client.refreshLane({ signal: controller.signal }).catch(() => null);
        if (lane && !controller.signal.aborted) {
          laneRetried = true;
          index -= 1;
          continue;
        }
        break;
      }
      // A rejected image part is a request-shape problem, not an account
      // problem: don't burn the other accounts on it, and stop advertising
      // image support for this model.
      // Image support is per-account, not per-model: DeepAI routes accounts to
      // backends with and without multimodal enabled. A rejection must fail
      // over to the next account instead of disabling the model for everyone.
      if (isMultimodalRejection(failure)) {
        accountPool.markVision(entry, false);
        failure.multimodal = true;
        const tried = index + 1;
        if (tried < attempts.length) continue;
        break;
      }
      const disposition = accountPool.markFailure(entry, failure);
      // Some accounts refuse chat bodies as "not one DeepAI Code sends"; the
      // request is normalized above, but fail over if another account would
      // accept it rather than stopping on the first refusal.
      if (!disposition.retryable && isInstallShapeRejection(failure)) {
        const tried = index + 1;
        if (tried < attempts.length) continue;
      }
      if (!disposition.retryable) break;
    }

    if (controller.signal.aborted) {
      if (upstream?.body) upstream.body.cancel().catch(() => {});
      return;
    }

    if (!upstream) {
      if (failure?.network) {
        throw new HttpError(502, `Could not reach DeepAI: ${failure.message}`, {
          type: "upstream_error",
          code: "upstream_unreachable",
        });
      }
      if (failure?.multimodal) {
        throw new HttpError(
          400,
          `DeepAI rejected the image for '${modelId}': the account(s) tried cannot read images. ` +
            `Add an account whose backend has multimodal enabled, or retry without images.`,
          { code: "multimodal_unsupported", param: "messages" },
        );
      }
      if (failure) {
        sendUpstreamFailure(response, failure, accountPool.lastAttempted?.headerLabel ?? null);
        return;
      }
      throw new HttpError(502, "DeepAI returned no response.", {
        type: "upstream_error",
        code: "upstream_unreachable",
      });
    }

    const headers = {
      "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-DeepAI2API-Account": selected?.headerLabel ?? "account",
      "X-DeepAI2API-Strategy": accountPool.strategy,
    };
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) headers["Retry-After"] = retryAfter;
    if (!(upstreamStream && !clientWantsStream)) response.writeHead(upstream.status, headers);

    if (!upstream.body) {
      response.end();
      return;
    }
    // The caller asked for a plain completion but the request had to be
    // streamed upstream: reassemble the SSE into one chat.completion object.
    if (upstreamStream && !clientWantsStream) {
      try {
        const text = await upstream.text();
        sendJson(response, upstream.status, collectSseCompletion(text, modelId, headers), headers);
      } catch (error) {
        if (!controller.signal.aborted) {
          logger.error?.(`[deepai2api] upstream stream failed: ${error?.message ?? error}`);
          if (!response.headersSent) {
            sendError(response, 502, "Could not read the DeepAI stream.", {
              type: "upstream_error",
              code: "upstream_unreachable",
            });
          }
        }
      }
      return;
    }

    try {
      await pipeline(Readable.fromWeb(upstream.body), response);
    } catch (error) {
      if (error?.code !== "ERR_STREAM_PREMATURE_CLOSE" && !controller.signal.aborted) {
        logger.error?.(`[deepai2api] upstream stream failed: ${error?.message ?? error}`);
      }
    }
  }

  async function handleUsage(request, response) {
    const now = Date.now();
    let force = false;
    try {
      force = new URL(request.url ?? "/", "http://localhost").searchParams.get("refresh") === "1";
    } catch {
      // Ignore malformed query strings; treat as a normal read.
    }

    const state = usageCache.get();
    const snapshots = { ...(state.accountSnapshots ?? {}) };
    // Migrate the previous single-account cache without mixing its balance into
    // another account's row.
    if (Object.keys(snapshots).length === 0 && accountPool.credentialCount <= 1) {
      const only = accountPool.entries[0];
      const key = only?.fingerprint ?? "anonymous";
      if (state.account || state.allowance || state.allowanceError || state.theosBlockedUntil) {
        snapshots[key] = {
          account: state.account ?? null,
          accountAt: state.accountAt ?? null,
          allowance: state.allowance ?? null,
          allowanceAt: state.allowanceAt ?? null,
          allowanceError: state.allowanceError ?? null,
          allowanceErrorBody: state.allowanceErrorBody ?? null,
          allowanceErrorAt: state.allowanceErrorAt ?? null,
          lastTheosAt: state.lastTheosAt ?? null,
          theosBlockedUntil: state.theosBlockedUntil ?? null,
        };
      }
    }

    const persist = (key, snapshot) => {
      snapshots[key] = snapshot;
      usageCache.patch({ accountSnapshots: { ...snapshots } });
    };

    const perAccount = await Promise.all(
      accountPool.entries.map(async (entry) => {
        const key = entry.fingerprint ?? "anonymous";
        const snapshot = { ...(snapshots[key] ?? {}) };
        let account = snapshot.account ?? null;
        let allowance = snapshot.allowance ?? null;
        let allowanceError = snapshot.allowanceError ?? null;
        let allowanceErrorBody = snapshot.allowanceErrorBody ?? null;
        let accountError = null;
        let theosBlockedUntil = snapshot.theosBlockedUntil ?? null;
        let accountAt = snapshot.accountAt ?? null;
        let allowanceAt = snapshot.allowanceAt ?? null;
        const lastTheosAt = snapshot.lastTheosAt ?? 0;

        if (typeof theosBlockedUntil === "number" && theosBlockedUntil > Date.now()) {
          entry.client.checkInBlockedUntil = Math.max(entry.client.checkInBlockedUntil ?? 0, theosBlockedUntil);
        }

        const accountFresh = Boolean(account) && Boolean(accountAt) && now - accountAt < ACCOUNT_CACHE_TTL_MS;
        const allowanceFresh = Boolean(allowance) && Boolean(allowanceAt) && now - allowanceAt < ALLOWANCE_CACHE_TTL_MS;
        const blocked = typeof theosBlockedUntil === "number" && now < theosBlockedUntil;
        const forceTooSoon = force && Boolean(lastTheosAt) && now - lastTheosAt < ALLOWANCE_FORCE_MIN_MS;

        const tasks = [];
        if (!accountFresh) {
          tasks.push(
            entry.client
              .getUsageSummary({ signal: AbortSignal.timeout(10_000) })
              .then((value) => {
                account = value;
                accountAt = Date.now();
              })
              .catch((error) => {
                accountError = error?.message ?? String(error);
              }),
          );
        }
        if (!allowanceFresh && !blocked && !forceTooSoon) {
          snapshot.lastTheosAt = now;
          persist(key, snapshot);
          tasks.push(
            entry.client
              .getAllowance({ signal: AbortSignal.timeout(10_000) })
              .then((value) => {
                allowance = cacheableAllowance(value);
                allowanceAt = Date.now();
                allowanceError = null;
                allowanceErrorBody = null;
                theosBlockedUntil = null;
              })
              .catch((error) => {
                allowanceError = error?.body?.error?.message ?? error?.message ?? String(error);
                allowanceErrorBody = error?.body ?? null;
                const code = error?.body?.error?.code;
                if (error?.status === 403 && (code === "check_in_refused" || /check[- ]in/i.test(allowanceError))) {
                  const refreshAt = allowance?.refresh_at ? Date.parse(allowance.refresh_at) : Number.NaN;
                  theosBlockedUntil = Math.max(
                    Number.isFinite(refreshAt) ? refreshAt + 60_000 : 0,
                    now + CHECK_IN_BLOCK_MS,
                  );
                  entry.client.checkInBlockedUntil = theosBlockedUntil;
                }
              }),
          );
        }
        await Promise.all(tasks);

        const finalSnapshot = {
          ...snapshot,
          account,
          accountAt,
          allowance: cacheableAllowance(allowance),
          allowanceAt,
          allowanceError,
          allowanceErrorBody,
          allowanceErrorAt: allowanceError ? Date.now() : null,
          lastTheosAt: snapshot.lastTheosAt ?? lastTheosAt,
          theosBlockedUntil,
        };
        persist(key, finalSnapshot);
        const age = allowanceAt ? Date.now() - allowanceAt : Infinity;
        return {
          label: entry.label,
          fingerprint: entry.fingerprint,
          account,
          allowance: cacheableAllowance(allowance),
          balance: numberOrNull(allowance?.balance),
          granted: numberOrNull(allowance?.granted),
          refresh_at: allowance?.refresh_at ?? null,
          allowance_at: allowanceAt,
          allowance_error: allowanceError,
          allowance_error_body: allowanceErrorBody,
          allowance_stale: Boolean(allowance) && age > ALLOWANCE_CACHE_TTL_MS,
          theos_blocked_until: theosBlockedUntil,
          account_error: accountError,
        };
      }),
    );

    const active = accountPool.reportEntry();
    const activeSnapshot = perAccount.find((entry) => entry.label === active?.label) ?? perAccount[0] ?? null;
    sendJson(response, 200, {
      account: activeSnapshot?.account ?? null,
      allowance: activeSnapshot?.allowance ?? null,
      allowance_stale: activeSnapshot?.allowance_stale ?? false,
      allowance_at: activeSnapshot?.allowance_at ?? null,
      allowance_error: activeSnapshot?.allowance_error ?? null,
      allowance_error_body: activeSnapshot?.allowance_error_body ?? null,
      theos_blocked_until: activeSnapshot?.theos_blocked_until ?? null,
      strategy: accountPool.strategy,
      active_account: active?.label ?? null,
      accounts: accountPool.describe().map((entry) => {
        const billing = perAccount.find((item) => item.label === entry.label);
        return {
          ...entry,
          balance: billing?.balance ?? null,
          granted: billing?.granted ?? null,
          refresh_at: billing?.refresh_at ?? null,
          allowance_at: billing?.allowance_at ?? null,
          allowance_error: billing?.allowance_error ?? null,
          allowance_stale: billing?.allowance_stale ?? false,
          theos_blocked_until: billing?.theos_blocked_until ?? null,
          account_error: billing?.account_error ?? null,
        };
      }),
      ...(activeSnapshot?.account_error ? { account_error: activeSnapshot.account_error } : {}),
    });
  }

  async function route(request, response) {
    setCors(response);
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    let pathname;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";
    } catch {
      throw new HttpError(400, "Invalid request URL.");
    }

    if (pathname === "/health" && request.method === "GET") {
      sendJson(response, 200, {
        status: "ok",
        name: "deepai2api",
        version,
        signed_in: accountPool.hasAccounts,
        accounts: accountPool.credentialCount,
        strategy: accountPool.strategy,
        active_account: accountPool.peek()?.label ?? null,
        upstream: catalogClient.baseUrl,
      });
      return;
    }

    if (pathname === "/" && request.method === "GET") {
      sendJson(response, 200, {
        name: "deepai2api",
        version,
        description: "OpenAI-compatible API for DeepAI Code models.",
        endpoints: [
          "GET /v1/models",
          "GET /v1/models/{id}",
          "POST /v1/chat/completions",
          "POST /v1/responses",
          "GET /v1/usage",
          "GET /v1/accounts",
          "GET /health",
        ],
      });
      return;
    }

    if (token) {
      const provided = readProvidedToken(request);
      if (!provided || !tokensEqual(provided, token)) {
        sendError(response, 401, "Invalid API key provided.", {
          code: "invalid_api_key",
          headers: { "WWW-Authenticate": 'Bearer realm="deepai2api"' },
        });
        return;
      }
    }

    if ((pathname === "/v1/accounts" || pathname === "/accounts") && request.method === "GET") {
      sendJson(response, 200, {
        object: "list",
        strategy: accountPool.strategy,
        data: accountPool.describe(),
      });
      return;
    }

    if ((pathname === "/v1/models" || pathname === "/models") && request.method === "GET") {
      await handleModels(request, response);
      return;
    }

    const modelMatch = /^\/(?:v1\/)?models\/(.+)$/.exec(pathname);
    if (modelMatch && request.method === "GET") {
      let decoded;
      try {
        decoded = decodeURIComponent(modelMatch[1]);
      } catch {
        throw new HttpError(400, "Invalid model id.", { code: "invalid_model", param: "model" });
      }
      const id = normalizeModelId(decoded);
      if (!id) throw new HttpError(400, "Invalid model id.", { code: "invalid_model", param: "model" });
      await handleModel(request, response, id);
      return;
    }

    if ((pathname === "/v1/chat/completions" || pathname === "/chat/completions") && request.method === "POST") {
      await handleCompletion(request, response, { responsesApi: false });
      return;
    }

    if ((pathname === "/v1/responses" || pathname === "/responses") && request.method === "POST") {
      await handleCompletion(request, response, { responsesApi: true });
      return;
    }

    if ((pathname === "/v1/usage" || pathname === "/usage") && request.method === "GET") {
      await handleUsage(request, response);
      return;
    }

    const knownPaths = new Set([
      "/v1/models",
      "/models",
      "/v1/chat/completions",
      "/chat/completions",
      "/v1/responses",
      "/responses",
      "/v1/usage",
      "/usage",
      "/health",
    ]);
    if (knownPaths.has(pathname) || modelMatch) {
      sendError(response, 405, `Method ${request.method} is not allowed for ${pathname}.`, {
        code: "method_not_allowed",
        headers: { Allow: pathname.includes("chat") || pathname.includes("responses") ? "POST, OPTIONS" : "GET, OPTIONS" },
      });
      return;
    }

    sendError(response, 404, `Unknown endpoint: ${pathname}`, { code: "not_found" });
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error) => {
      if (response.writableEnded || response.destroyed) return;
      if (error instanceof HttpError) {
        sendError(response, error.status, error.message, {
          type: error.type,
          code: error.code,
          param: error.param,
          headers: error.headers,
        });
        return;
      }
      if (error?.code === "PAYLOAD_TOO_LARGE") {
        sendError(response, 413, "Request body is too large.", { code: "request_too_large" });
        request.destroy();
        return;
      }
      logger.error?.(`[deepai2api] request failed: ${error?.stack ?? error}`);
      sendError(response, 500, "Internal server error.", { type: "server_error", code: "internal_error" });
    });
  });

  server.on("clientError", (error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  if (idleExitMs > 0) {
    let lastActivity = Date.now();
    let activeRequests = 0;
    let idleFired = false;
    let idleTimer = null;
    server.on("request", (_request, response) => {
      activeRequests += 1;
      lastActivity = Date.now();
      response.once("close", () => {
        activeRequests = Math.max(0, activeRequests - 1);
        lastActivity = Date.now();
      });
    });
    const checkEvery = Math.min(5_000, Math.max(100, Math.floor(idleExitMs / 4)));
    idleTimer = setInterval(() => {
      if (idleFired || activeRequests > 0 || Date.now() - lastActivity < idleExitMs) return;
      idleFired = true;
      clearInterval(idleTimer);
      idleTimer = null;
      onIdle?.();
      server.emit("idle");
    }, checkEvery);
    idleTimer.unref?.();
    server.once("close", () => {
      clearInterval(idleTimer);
      idleTimer = null;
    });
  }

  if (activation) server.activation = activation;

  return server;
}

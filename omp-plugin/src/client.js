import { PROVIDER_ID, PLUGIN_VERSION } from "./config.js";

function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms.`)), timeoutMs) : null;
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export class DeepAIServerClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.modelsCache = null;
    this.usageCache = null;
  }

  headers() {
    const headers = {
      Accept: "application/json",
      "User-Agent": `omp-deepai2api/${PLUGIN_VERSION}`,
    };
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`;
    return headers;
  }

  async requestJson(path, { signal, timeoutMs = 5_000, method = "GET" } = {}) {
    const combined = combineSignals(signal, timeoutMs);
    try {
      const response = await this.fetch(`${this.config.url}${path}`, {
        method,
        headers: this.headers(),
        redirect: "error",
        signal: combined.signal,
      });
      const text = await response.text();
      let body = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      if (!response.ok) {
        const message = typeof body === "object" && body?.error?.message ? body.error.message : `HTTP ${response.status}`;
        const error = new Error(message);
        error.status = response.status;
        error.body = body;
        throw error;
      }
      return body;
    } finally {
      combined.cleanup();
    }
  }

  async health({ signal } = {}) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const body = await this.requestJson("/health", { signal, timeoutMs: 1_500 });
        return { ok: true, ...body };
      } catch (error) {
        if (attempt === 3) {
          return { ok: false, error: error?.message ?? String(error), status: error?.status ?? 0 };
        }
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }
  }

  async models({ force = false, signal } = {}) {
    const now = Date.now();
    if (!force && this.modelsCache && now - this.modelsCache.at < 60_000) return this.modelsCache.value;
    const body = await this.requestJson("/v1/models", { signal, timeoutMs: 5_000 });
    const models = Array.isArray(body?.data) ? body.data : [];
    if (models.length === 0) throw new Error("deepai2api returned an empty model catalog.");
    this.modelsCache = { at: now, value: models };
    return models;
  }

  async usage({ force = false, refresh = false, signal } = {}) {
    const now = Date.now();
    if (!force && !refresh && this.usageCache && now - this.usageCache.at < this.config.usageTtlMs) {
      return this.usageCache.value;
    }
    const path = refresh ? "/v1/usage?refresh=1" : "/v1/usage";
    const body = await this.requestJson(path, { signal, timeoutMs: 10_000 });
    this.usageCache = { at: now, value: body };
    return body;
  }
}

export function providerApiKey(config) {
  return config.token || "deepai2api";
}

export { PROVIDER_ID };

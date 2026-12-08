import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { PLUGIN_VERSION, PROVIDER_ID, readPluginConfig } from "./config.js";
import { DeepAIServerClient } from "./client.js";
import {
  FALLBACK_MODELS,
  loadModelSnapshot,
  normalizeModelList,
  saveModelSnapshot,
  toProviderModel,
} from "./models.js";
import { loadFooterEnabled, resolveFooterToggle, saveFooterEnabled } from "./footer-state.js";
import { ensureServer, findServerBin } from "./server.js";
import { balanceSpent, formatPanel, formatStatus, parseUsagePayload, toUsageReport } from "./usage.js";
import { createOutputPanel } from "./panel.js";

const USAGE_STATUS_KEY = "deepai-usage";
const LIVE_TICK_MS = 15_000;
const COMMAND = "deepai-code";

const HELP_TEXT = [
  "DeepAI Code commands",
  "",
  `  /${COMMAND}            status, Theos balance, and model rates`,
  `  /${COMMAND} credits    Theos balance and refresh time`,
  `  /${COMMAND} models     frontier and unmetered model rates`,
  `  /${COMMAND} rates      alias for models`,
  `  /${COMMAND} footer on|off   toggle the DeepAI credit footer`,
  `  /${COMMAND} refresh    refresh the local server, catalog, and balance`,
  `  /${COMMAND} start      start deepai2api if it is not running`,
  `  /${COMMAND} login      how to sign in / save a DeepAI key`,
  `  /${COMMAND} help       this help`,
].join("\n");

export default async function deepaiExtension(pi) {
  let pluginRoot;
  try {
    // Resolve the symlink installed by `omp plugin link` to the real checkout;
    // otherwise `../bin/deepai2api.mjs` points into node_modules.
    pluginRoot = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
  } catch {
    pluginRoot = fileURLToPath(new URL("..", import.meta.url));
  }
  const config = readPluginConfig();
  const client = new DeepAIServerClient(config);
  const logger = pi.logger ?? console;
  // Stable per OMP session; forwarded as X-Session-Affinity and used by the
  // server as an upstream prompt_cache_key when the request lacks one. DeepAI
  // caches prefixes automatically, so this only helps keep a session on the
  // same backend; cache hits do not depend on it.
  const sessionAffinity = randomUUID();

  let models = loadModelSnapshot(config.modelsPath) ?? FALLBACK_MODELS;
  let usage = null;
  let health = { ok: false };
  let lastServer = null;
  let sessionSpent = 0;
  let turn = null;
  let tick = null;
  let refreshPromise = null;
  let usageReport = null;
  let usageReportAt = 0;
  let usageProviderFailureAt = 0;
  let footerEnabled = loadFooterEnabled(config.footerStatePath);
  let lastStatusText = null;
  let lastStatusCtx = null;
  // Socket-activated servers are started on the first request.
  const USAGE_REPORT_TTL_MS = 5 * 60_000;

  function invalidateUsageReport() {
    usageReport = null;
    usageReportAt = 0;
  }

  function modelById(id) {
    return models.find((model) => model.id === id) ?? null;
  }

  function registerProvider() {
    pi.registerProvider(PROVIDER_ID, {
      name: "DeepAI Code",
      baseUrl: `${config.url}/v1`,
      api: "openai-completions",
      apiKey: config.token || "deepai2api",
      authHeader: true,
      headers: { "X-Session-Affinity": sessionAffinity },
      models: models.map(toProviderModel),
      fetchDynamicModels: async () => {
        try {
          const live = normalizeModelList(await client.models({ force: true }));
          if (live.length) {
            models = live;
            saveModelSnapshot(config.modelsPath, models);
          }
        } catch {
          // The static/snapshot rows remain valid fallbacks.
        }
        return models.map(toProviderModel);
      },
      usage: {
        id: PROVIDER_ID,
        async fetchUsage() {
          const now = Date.now();
          if (usageReport && now - usageReportAt < USAGE_REPORT_TTL_MS) return usageReport;
          if (now - usageProviderFailureAt < 30_000) return usageReport;
          try {
            const raw = await client.usage({ force: false });
            const parsed = parseUsagePayload(raw);
            usage = parsed;
            usageReport = toUsageReport(parsed);
            usageReportAt = Date.now();
            return usageReport;
          } catch {
            usageProviderFailureAt = Date.now();
            return usageReport ?? (usage ? toUsageReport(usage) : null);
          }
        },
      },
    });
  }

  registerProvider();

  function ctxModel(ctx) {
    const model = ctx?.model;
    if (!model || typeof model.id !== "string") return null;
    if (model.provider !== undefined && model.provider !== PROVIDER_ID) return null;
    return model.id.startsWith(`${PROVIDER_ID}/`) ? model.id.slice(PROVIDER_ID.length + 1) : model.id;
  }

  function writeStatus(ctx, text) {
    if (ctx?.hasUI === false) return;
    try {
      ctx?.ui?.setStatus?.(USAGE_STATUS_KEY, text);
    } catch {
      // Status updates are best-effort.
    }
  }

  function setStatus(ctx, text) {
    if (ctx) lastStatusCtx = ctx;
    lastStatusText = text;
    writeStatus(ctx, footerEnabled ? text : "");
  }

  function applyFooterEnabled(enabled, ctx) {
    footerEnabled = enabled;
    writeStatus(ctx ?? lastStatusCtx, enabled ? (lastStatusText ?? "") : "");
  }

  function stopTick() {
    if (tick) {
      clearInterval(tick);
      tick = null;
    }
  }

  async function doRefresh({ force = false, refresh = false, signal } = {}) {
    let error = null;
    try {
      lastServer = await ensureServer(client, config, pluginRoot, { signal });
      health = lastServer.health;
    } catch (cause) {
      error = cause?.message ?? String(cause);
      health = await client.health({ signal });
      logger.warn?.(`[deepai2api] ${error}`);
    }


    const [liveModels, liveUsage] = await Promise.all([
      client.models({ force, signal }).catch((cause) => ({
        error: cause?.message ?? String(cause),
      })),
      client.usage({ force, refresh, signal }).catch((cause) => ({
        error: cause?.message ?? String(cause),
      })),
    ]);

    if (Array.isArray(liveModels)) {
      const normalized = normalizeModelList(liveModels);
      if (normalized.length) {
        models = normalized;
        saveModelSnapshot(config.modelsPath, models);
        registerProvider();
      }
    } else if (liveModels?.error && !error) {
      error = liveModels.error;
    }

    if (liveUsage && !liveUsage.error) {
      const parsed = parseUsagePayload(liveUsage);
      if (parsed.balance === null && usage && usage.balance !== null && parsed.allowanceError) {
        parsed.balance = usage.balance;
        parsed.granted = usage.granted;
        parsed.refreshAt = usage.refreshAt;
        parsed.stale = true;
      } else if (parsed.allowanceStale) {
        parsed.stale = true;
      }
      usage = parsed;
      invalidateUsageReport();
    } else if (liveUsage?.error && !error) {
      error = liveUsage.error;
    }

    return { server: lastServer, health, usage, models, error };
  }

  function refresh(options) {
    if (refreshPromise) return refreshPromise;
    refreshPromise = doRefresh(options).finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  function commandOut(ctx, text) {
    const fallback = () => {
      if (ctx?.ui?.notify) ctx.ui.notify(text, "info");
      else logger.info?.(text);
    };
    if (!ctx?.ui?.custom) {
      fallback();
      return;
    }
    void ctx.ui
      .custom((host, _theme, kb, done) => createOutputPanel(text, host ?? {}, done, kb), {
        overlay: true,
      })
      .catch(fallback);
  }

  function loginText() {
    const bin = findServerBin(config, pluginRoot);
    const lines = ["Sign in to DeepAI Code", ""];
    if (bin) {
      lines.push("Run this in a terminal on the machine running deepai2api:");
      lines.push(`  node ${bin} login`);
    } else {
      lines.push("The deepai2api server executable was not found.");
      lines.push("Set DEEPAI2API_BIN to bin/deepai2api.mjs, then run:");
      lines.push("  node <deepai2api>/bin/deepai2api.mjs login");
    }
    lines.push("");
    lines.push("The browser flow creates or signs in to a DeepAI account and saves the key");
    lines.push("to ~/.config/deepai2api/config.json. The plugin never handles that key.");
    lines.push(`Then run /${COMMAND} refresh.`);
    return lines.join("\n");
  }

  pi.on("session_start", async (_event, ctx) => {
    footerEnabled = loadFooterEnabled(config.footerStatePath);
    const result = await refresh({ force: true });
    setStatus(ctx, formatStatus(result.usage, { sessionSpent, offline: !result.health.ok }));
  });

  pi.on("turn_start", async (_event, ctx) => {
    stopTick();
    turn = null;
    if (!health.ok) {
      try {
        lastServer = await ensureServer(client, config, pluginRoot);
        health = lastServer.health;

      } catch {
        // The turn will surface the connection error through the provider.
      }
    }
    const modelId = ctxModel(ctx);
    if (!modelId) return;
    const model = modelById(modelId);
    const baseline = usage?.balance ?? null;
    turn = { modelId, model, baseline, spent: 0, ctx };
    setStatus(ctx, formatStatus(usage, { sessionSpent, offline: !health.ok }));

    if (usage?.signedIn && baseline !== null && model?.tier === "frontier") {
      tick = setInterval(() => {
        void (async () => {
          if (!turn) return;
          try {
            const raw = await client.usage({ force: false });
            const latest = parseUsagePayload(raw);
            usage = latest;
            invalidateUsageReport();
            const spent = balanceSpent(turn.baseline, latest.balance);
            turn.spent = spent;
            setStatus(ctx, formatStatus(latest, { sessionSpent, turnSpent: spent, offline: !health.ok }));
          } catch {
            // The next tick or turn_end will retry.
          }
        })();
      }, LIVE_TICK_MS);
      tick.unref?.();
    }
  });

  pi.on("turn_end", async (_event, ctx) => {
    stopTick();
    const current = turn;
    turn = null;
    if (!current) return;

    let latest = usage;
    try {
      const raw = await client.usage({ force: true, refresh: true });
      latest = parseUsagePayload(raw);
      usage = latest;
      invalidateUsageReport();
    } catch {
      // Keep the last known balance.
    }

    let spent =
      latest && latest.balance !== null && current.baseline !== null
        ? balanceSpent(current.baseline, latest.balance)
        : current.spent;
    // Unmetered models never spend Theos; don't attribute another session's spend.
    if (current.model?.theosPerRequest === 0) spent = 0;
    if (spent > 0) sessionSpent += spent;
    setStatus(ctx, formatStatus(latest, { sessionSpent, turnSpent: spent, offline: !health.ok }));
  });

  pi.on("session_stop", async () => {
    stopTick();

    turn = null;
  });

  function handleFooterToggle(value, ctx) {
    const current = loadFooterEnabled(config.footerStatePath);
    const toggle = resolveFooterToggle(value, current);
    const notify = (text, type = "info") => {
      if (ctx?.ui?.notify) ctx.ui.notify(text, type);
      else logger.info?.(text);
    };
    if (toggle.action === "status") {
      notify(`DeepAI credit footer: ${current ? "on" : "off"}`);
      return;
    }
    if (toggle.action === "invalid") {
      notify(`Usage: /${COMMAND} footer [on|off|status]`, "warning");
      return;
    }
    footerEnabled = toggle.enabled;
    saveFooterEnabled(config.footerStatePath, toggle.enabled);
    applyFooterEnabled(toggle.enabled, ctx);
    notify(`DeepAI credit footer ${toggle.enabled ? "on" : "off"}`);
  }

  pi.registerCommand(COMMAND, {
    description: "DeepAI Code status, Theos credits, and model rates",
    getArgumentCompletions(prefix) {
      const trimmed = String(prefix ?? "").trim();
      const footerMatch = trimmed.match(/^footer\s+(.*)$/);
      if (footerMatch) {
        const items = ["on", "off", "status"];
        const filtered = items.filter((item) => item.startsWith(footerMatch[1] || ""));
        return filtered.length ? filtered.map((value) => ({ value, label: value })) : null;
      }
      const items = ["status", "credits", "models", "rates", "footer", "refresh", "start", "login", "help"];
      const filtered = items.filter((item) => item.startsWith(trimmed));
      return filtered.length ? filtered.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const parts = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      const command = parts[0]?.toLowerCase() || "status";
      if (command === "footer") {
        handleFooterToggle(parts[1] ?? "", ctx);
        return;
      }
      if (command === "help") {
        commandOut(ctx, HELP_TEXT);
        return;
      }
      if (command === "login") {
        commandOut(ctx, loginText());
        return;
      }
      if (!["status", "credits", "models", "rates", "refresh", "start"].includes(command)) {
        commandOut(ctx, `Unknown subcommand: ${command}\n\n${HELP_TEXT}`);
        return;
      }
      const result = await refresh({
        force: command === "refresh" || command === "start",
        refresh: command === "refresh" || command === "start",
      });
      const mode =
        command === "credits" ? "credits" : command === "models" || command === "rates" ? "models" : "status";
      commandOut(
        ctx,
        formatPanel({
          usage: result.usage,
          models: result.models,
          health: result.health,
          config,
          server: result.server,
          error: result.error,
          mode,
        }),
      );
      setStatus(ctx, formatStatus(result.usage, { sessionSpent, offline: !result.health.ok }));
    },
  });

  logger.info?.(`[deepai2api] plugin ${PLUGIN_VERSION} loaded; server ${config.url}${config.token ? " (token set)" : ""}`);
}

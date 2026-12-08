import { PROVIDER_ID } from "./config.js";
import { ratePanelLines } from "./models.js";

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function timestampOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function formatAccountTheos(entry, fallback = null) {
  const balance = entry.balance ?? fallback?.balance ?? null;
  const granted = entry.granted ?? fallback?.granted ?? null;
  if (balance === null && entry.allowance_error) return "Theos unavailable";
  const formatted = `${formatTheos(balance)} / ${formatTheos(granted)} Theos`;
  return typeof balance === "number" && balance < 0 ? `${formatted} (overage)` : formatted;
}

function accountState(entry) {
  if (entry.allowance_error && entry.available === false) return "unavailable, cooling down";
  if (entry.allowance_error) return "unavailable";
  if (entry.available === false) return "cooling down";
  if (entry.anonymous) return "anonymous";
  if (typeof entry.balance === "number" && entry.balance < 0) return "overage";
  if (typeof entry.balance === "number" && entry.balance === 0) return "exhausted";
  if (entry.available === true) return "ready";
  return "status unknown";
}

function parsePoolAccount(entry) {
  const item = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
  return {
    ...item,
    balance: numberOrNull(item.balance),
    granted: numberOrNull(item.granted),
    refresh_at: typeof item.refresh_at === "string" ? item.refresh_at : null,
    allowance_error: typeof item.allowance_error === "string" ? item.allowance_error : null,
    allowance_stale: item.allowance_stale === true,
  };
}

export function parseUsagePayload(payload) {
  const poolAccounts = Array.isArray(payload?.accounts) ? payload.accounts.map(parsePoolAccount) : [];
  const account = payload && typeof payload.account === "object" && payload.account ? payload.account : null;
  const allowance = payload && typeof payload.allowance === "object" && payload.allowance ? payload.allowance : null;
  const balance = numberOrNull(allowance?.balance);
  const granted = numberOrNull(allowance?.granted);
  const refreshAt = allowance?.refresh_at ? Date.parse(allowance.refresh_at) : Number.NaN;
  return {
    signedIn: account?.is_authenticated === true,
    plan: typeof account?.plan === "string" ? account.plan : "unknown",
    pro: account?.is_pro === true,
    balance,
    granted,
    enabled: allowance?.enabled === true,
    refreshAt: Number.isFinite(refreshAt) ? refreshAt : null,
    allowance,
    account,
    allowanceError: typeof payload?.allowance_error === "string" ? payload.allowance_error : null,
    allowanceErrorBody: payload?.allowance_error_body ?? null,
    allowanceStale: payload?.allowance_stale === true,
    allowanceAt: numberOrNull(payload?.allowance_at),
    theosBlockedUntil: numberOrNull(payload?.theos_blocked_until),
    strategy: typeof payload?.strategy === "string" ? payload.strategy : null,
    activeAccount: typeof payload?.active_account === "string" ? payload.active_account : null,
    poolAccounts,
    accountCount: poolAccounts.length,
    stale: false,
    raw: payload,
  };
}

export function toUsageReport(usage) {
  const fetchedAt = Date.now();
  if (!usage) return null;

  const accounts = usage.poolAccounts ?? [];
  if (accounts.length > 1) {
    const limits = accounts
      .filter((entry) => entry.balance !== null && entry.granted !== null && entry.granted > 0)
      .map((entry) => {
        const used = Math.max(0, entry.granted - entry.balance);
        const remainingFraction = entry.granted > 0 ? entry.balance / entry.granted : 0;
        return {
          id: `theos-daily-${entry.label}`,
          label: `Daily Theos · ${entry.label}${entry.label === usage.activeAccount ? " (active)" : ""}`,
          scope: { provider: PROVIDER_ID, account: entry.label },
          window: entry.refresh_at
            ? { id: "daily", label: "Daily allowance", resetsAt: timestampOrNull(entry.refresh_at) }
            : { id: "daily", label: "Daily allowance" },
          amount: {
            used,
            limit: entry.granted,
            remaining: entry.balance,
            remainingFraction,
            unit: "credits",
          },
          status: entry.balance <= 0 ? "exhausted" : remainingFraction < 0.2 ? "warning" : "ok",
          notes: [
            ...(entry.allowance_stale ? ["Last known balance; DeepAI has not confirmed it recently."] : []),
            ...(entry.allowance_error ? [`DeepAI Theos error: ${entry.allowance_error}`] : []),
          ],
        };
      });
    const missing = accounts
      .filter((entry) => entry.balance === null || entry.granted === null)
      .map((entry) => `${entry.label}: ${entry.allowance_error || "Theos unavailable"}`);
    return {
      provider: PROVIDER_ID,
      fetchedAt,
      limits,
      notes: [
        `Account strategy: ${usage.strategy ?? "failover"}. Active account: ${usage.activeAccount ?? "unknown"}.`,
        ...missing,
        "Frontier models spend Theos per request; unmetered models cost 0.",
      ],
      raw: usage.raw,
    };
  }

  if (usage.balance === null || usage.granted === null || usage.granted <= 0) {
    return {
      provider: PROVIDER_ID,
      fetchedAt,
      limits: [],
      notes: [
        usage.allowanceError
          ? `DeepAI Theos unavailable: ${usage.allowanceError}`
          : usage.signedIn
            ? "DeepAI did not report a Theos allowance."
            : "Anonymous free tier — sign in to DeepAI Code for the daily Theos allowance.",
      ],
      raw: usage.raw,
    };
  }
  const used = Math.max(0, usage.granted - usage.balance);
  const remainingFraction = usage.granted > 0 ? usage.balance / usage.granted : 0;
  return {
    provider: PROVIDER_ID,
    fetchedAt,
    limits: [
      {
        id: "theos-daily",
        label: "Daily Theos",
        scope: { provider: PROVIDER_ID },
        window: usage.refreshAt
          ? { id: "daily", label: "Daily allowance", resetsAt: usage.refreshAt }
          : { id: "daily", label: "Daily allowance" },
        amount: {
          used,
          limit: usage.granted,
          remaining: usage.balance,
          remainingFraction,
          unit: "credits",
        },
        status: usage.balance <= 0 ? "exhausted" : remainingFraction < 0.2 ? "warning" : "ok",
        notes: [`Plan: ${usage.plan}${usage.pro ? " (Pro)" : ""}`],
      },
    ],
    notes: [
      "Frontier models spend Theos per request; unmetered models cost 0.",
      ...(usage.stale ? ["The allowance is the last known value; DeepAI has not confirmed it recently."] : []),
      ...(usage.allowanceError ? [`DeepAI Theos error: ${usage.allowanceError}`] : []),
    ],
    raw: usage.raw,
  };
}

export function formatTheos(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "?";
}

export function formatRefresh(refreshAt, now = Date.now()) {
  if (!refreshAt) return "unknown";
  const date = new Date(refreshAt);
  const stamp = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const seconds = Math.max(0, Math.round((refreshAt - now) / 1000));
  if (seconds === 0) return `${stamp} (now)`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const left = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  return `${stamp} (in ${left})`;
}

function compactAmount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function compactAccount(entry, index, active) {
  const rawLabel = typeof entry.label === "string" && entry.label ? entry.label : `acct${index + 1}`;
  const label = rawLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || `acct${index + 1}`;
  const who = `${label}${active ? "*" : ""}`;
  const amount = entry.balance === null || entry.granted === null
    ? "?/?"
    : `${compactAmount(entry.balance)}/${compactAmount(entry.granted)}`;
  let state = "";
  if (entry.allowance_error) state = "ERR";
  else if (entry.available === false) state = "WAIT";
  else if (typeof entry.balance === "number" && entry.balance < 0) state = "OVR";
  else if (entry.balance === 0) state = "EMPTY";
  else if (entry.allowance_stale) state = "STALE";
  return `${who} ${amount}${state ? ` ${state}` : ""}`;
}

export function formatStatus(usage, { turnSpent = 0, sessionSpent = 0, offline = false } = {}) {
  if (offline) return "✧ DeepAI · server offline";
  if (!usage) return "✧ DeepAI · anonymous";
  if (!usage.signedIn && usage.accountCount <= 1) return "✧ DeepAI · anonymous";
  if (usage.balance === null && usage.accountCount <= 1) {
    return usage.allowanceError ? "✧ DeepAI · Theos unavailable" : `✧ DeepAI · ${usage.plan}`;
  }
  if (usage.accountCount > 1 && !usage.poolAccounts.length) {
    return `✧ ${formatTheos(usage.balance)}/${formatTheos(usage.granted)} Theos`;
  }
  if (usage.accountCount > 1) {
    const active = usage.poolAccounts.find((entry) => entry.label === usage.activeAccount);
    const index = active ? usage.poolAccounts.indexOf(active) : -1;
    const rawLabel = active ? String(active.label || `acct${index + 1}`) : "no-active";
    const label = rawLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || `acct${index + 1}`;
    const amount = active ? compactAccount(active, index, false).replace(/^\S+\s*/, "") : "?/?";
    const turn = turnSpent > 0.0001 ? ` · −${formatTheos(turnSpent)} turn` : "";
    const session = sessionSpent > 0.0001 ? ` · −${formatTheos(sessionSpent)} session` : "";
    const strategy = usage.strategy ? ` · ${usage.strategy}` : "";
    return `✧ ${label} ${amount} · ${usage.accountCount} accounts${turn}${session}${strategy}`;
  }
  const balance = `${formatTheos(usage.balance)}/${formatTheos(usage.granted)} Theos`;
  const turn = turnSpent > 0.0001 ? ` · −${formatTheos(turnSpent)} turn` : "";
  const session = sessionSpent > 0.0001 ? ` · −${formatTheos(sessionSpent)} session` : "";
  const stale = usage.stale ? " · stale" : "";
  return `✧ ${balance}${turn}${session}${stale}`;
}

export function balanceSpent(before, after) {
  if (typeof before !== "number" || typeof after !== "number") return 0;
  return before > after ? before - after : 0;
}

export function formatPanel({ usage, models, health, config, server, error, mode = "status" }) {
  const lines = [];
  const account = usage ?? null;
  lines.push("DeepAI Code");
  lines.push(`Server   ${config.url}  ·  ${health?.ok ? "healthy" : "offline"}`);
  if (health?.signed_in !== undefined) lines.push(`Account  ${health.signed_in ? "signed in" : "anonymous"}`);
  if (account) {
    lines.push(
      `Plan     ${account.plan}${account.pro ? " (Pro)" : ""}  ·  ${account.signedIn ? "authenticated" : "not authenticated"}`,
    );
    if (account.accountCount <= 1) {
      if (account.balance !== null) {
        lines.push(
          `Theos    ${formatTheos(account.balance)} / ${formatTheos(account.granted)}${account.stale ? " (last known)" : ""}`,
        );
        lines.push(`Refresh  ${formatRefresh(account.refreshAt)}`);
      } else {
        lines.push(account.allowanceError ? "Theos    unavailable" : "Theos    not reported");
      }
    }
    if (account.allowanceError) lines.push(`Check-in ${account.allowanceError}`);
    if (account.theosBlockedUntil) lines.push(`Blocked  ${formatRefresh(account.theosBlockedUntil)}`);
    if (account.accountCount > 1) {
      lines.push(`Accounts ${account.accountCount}  ·  strategy ${account.strategy ?? "failover"}`);
      for (const [index, entry] of account.poolAccounts.entries()) {
        const label = typeof entry.label === "string" && entry.label ? entry.label : `account ${index + 1}`;
        const active = entry.label === account.activeAccount ? " * (active)" : "";
        const stale = entry.allowance_stale ? " (last known)" : "";
        const state = accountState(entry);
        const until = entry.available === false && entry.cooldown_until
          ? ` until ${formatRefresh(timestampOrNull(entry.cooldown_until))}`
          : "";
        const refreshAt = timestampOrNull(entry.refresh_at);
        lines.push(`  ${label}${active}  ·  ${formatAccountTheos(entry, entry.label === account.activeAccount ? account : null)}${stale}`);
        if (refreshAt !== null) lines.push(`    Refresh  ${formatRefresh(refreshAt)}`);
        lines.push(`    Status   ${state}${until}`);
        if (entry.allowance_error) lines.push(`    Check-in ${entry.allowance_error}`);
      }
    }
  }
  if (server?.started) lines.push(`Server   started by plugin (pid ${server.pid ?? "?"})`);
  if (error) lines.push(`Error    ${error}`);

  const includeRates = mode === "status" || mode === "models";
  const includeCredits = mode === "status" || mode === "credits";
  if (includeCredits && models?.length) {
    const frontier = models.filter((model) => model.tier === "frontier").length;
    lines.push(`Catalog  ${models.length} models  ·  ${models.length - frontier} unmetered / ${frontier} frontier`);
  }
  if (includeRates && models?.length) {
    lines.push("");
    lines.push(...ratePanelLines(models));
    lines.push("");
    lines.push("Rates are typical per request, not caps; longer tasks spend more.");
  }
  if (!account?.signedIn) {
    lines.push("");
    lines.push("Anonymous mode works for the free legacy models. To use frontier models");
    lines.push("with the daily Theos allowance, run `deepai2api login` in a terminal.");
  }
  return lines.join("\n");
}


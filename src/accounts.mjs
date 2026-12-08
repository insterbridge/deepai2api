import { DeepAIClient, fingerprintApiKey } from "./deepai.mjs";

export const ACCOUNT_STRATEGIES = Object.freeze(["failover", "rotate"]);

const RETRYABLE_STATUS = new Set([401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504]);
const AUTH_COOLDOWN_MS = 5 * 60_000;
const PAYMENT_COOLDOWN_MS = 10 * 60_000;
const RATE_COOLDOWN_MS = 60_000;
const DAILY_COOLDOWN_MS = 6 * 60 * 60_000;
const UPSTREAM_COOLDOWN_MS = 15_000;

export function normalizeStrategy(value, fallback = "failover") {
  if (typeof value !== "string") return fallback;
  const text = value.trim().toLowerCase();
  if (text === "round-robin" || text === "roundrobin" || text === "rr") return "rotate";
  return ACCOUNT_STRATEGIES.includes(text) ? text : fallback;
}

export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value * 1000);
  if (typeof value !== "string" || !value.trim()) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/**
 * A 400 normally means the request shape is wrong and every account would fail
 * identically. These specific messages instead describe the account/install
 * being refused, so failover is worth trying.
 */
const ACCOUNT_SCOPED_REJECTION =
  /not one DeepAI Code sends|invalid_api_key|auth_required|account .*(?:suspend|block|disabl)|quota|theos/i;

export function isAccountScopedRejection(failure) {
  const body = failure?.body;
  const message =
    (typeof body === "object" && body && (body.error?.message ?? body.message)) ||
    (typeof body === "string" ? body : "");
  return ACCOUNT_SCOPED_REJECTION.test(String(message ?? ""));
}

function headerSafe(value) {
  return String(value ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 64) || "account";
}

function makeEntry({ label, apiKey, client, anonymous = false, visionCapable = null, machinePinned = false }) {
  return {
    id: label,
    label,
    headerLabel: headerSafe(label),
    anonymous,
    apiKey,
    fingerprint: apiKey ? fingerprintApiKey(apiKey) : null,
    client,
    visionCapable: visionCapable === true ? true : visionCapable === false ? false : null,
    machinePinned: machinePinned === true,
    cooldownUntil: 0,
    lastUsedAt: 0,
    lastFailure: null,
    lastSuccessAt: 0,
  };
}

/**
 * A set of DeepAI clients tried according to a strategy:
 *
 * - `failover` uses the configured order, preferring accounts that are not in
 *   cooldown. A rejected/limited account is skipped until its cooldown ends.
 * - `rotate` advances one account per request, still preferring healthy
 *   accounts when the rotated-to account is cooling down.
 *
 * Cooldowns are deliberately conservative: a failing key must not be retried
 * on every request, but the pool always keeps a cooling account as the last
 * resort so a temporary DeepAI outage does not hard-fail all traffic.
 */
export class AccountPool {
  constructor({
    accounts = [],
    strategy = "failover",
    baseUrl,
    machineId,
    clientFactory = (options) => new DeepAIClient(options),
  } = {}) {
    this.strategy = normalizeStrategy(strategy);
    this.cursor = 0;
    this.lastAttempted = null;
    this.lastSuccessful = null;
    this.baseUrl = baseUrl;
    this.machineId = machineId;
    this.clientFactory = clientFactory;
    this.entries = accounts.map((account, index) => {
      const label = account.label || `account-${index + 1}`;
      return makeEntry({
        label,
        apiKey: account.apiKey,
        client: clientFactory({
          apiKey: account.apiKey,
          baseUrl,
          // An account may pin its own machine identity; otherwise inherit.
          machineId: account.machineId ?? machineId,
          sendMachineHeader: account.sendMachineHeader !== false,
        }),
        visionCapable: account.visionCapable,
        machinePinned: Boolean(account.machineId),
      });
    });
    this.anonymous = this.entries.length === 0;
    if (this.anonymous) {
      this.entries.push(
        makeEntry({
          label: "anonymous",
          apiKey: "",
          client: clientFactory({ apiKey: "", baseUrl, machineId, sendMachineHeader: false }),
          anonymous: true,
        }),
      );
    }
    this.catalogClient = this.entries[0].client;
  }

  /** Wrap an already-constructed client (used by embedders and tests). */
  static fromClient(client, { strategy = "failover", label = "default" } = {}) {
    const apiKey = client.apiKey ?? "";
    return new AccountPool({
      accounts: apiKey ? [{ label, apiKey }] : [],
      strategy,
      clientFactory: () => client,
    });
  }

  /**
   * Swap the pool after a config change (SIGHUP). Requests already in flight
   * keep using the entries they captured; only new requests see the new pool.
   */
  replace(accounts = [], strategy = this.strategy) {
    const previous = new Map(this.entries.map((entry) => [entry.fingerprint ?? "anonymous", entry]));
    const restore = (entry) => {
      const old = previous.get(entry.fingerprint ?? "anonymous");
      if (!old) return entry;
      entry.cooldownUntil = old.cooldownUntil;
      entry.lastUsedAt = old.lastUsedAt;
      entry.lastSuccessAt = old.lastSuccessAt;
      entry.lastFailure = old.lastFailure;
      if ("checkInBlockedUntil" in old.client && "checkInBlockedUntil" in entry.client) {
        entry.client.checkInBlockedUntil = old.client.checkInBlockedUntil;
      }
      return entry;
    };

    this.strategy = normalizeStrategy(strategy, this.strategy);
    this.entries = accounts.map((account, index) => {
      const label = account.label || `account-${index + 1}`;
      return restore(
        makeEntry({
          label,
          apiKey: account.apiKey,
          client: this.clientFactory({
            apiKey: account.apiKey,
            baseUrl: this.baseUrl,
            machineId: account.machineId ?? this.machineId,
            sendMachineHeader: account.sendMachineHeader !== false,
          }),
          visionCapable: account.visionCapable,
          machinePinned: Boolean(account.machineId),
        }),
      );
    });
    this.anonymous = this.entries.length === 0;
    if (this.anonymous) {
      this.entries.push(
        restore(
          makeEntry({
            label: "anonymous",
            apiKey: "",
            client: this.clientFactory({
              apiKey: "",
              baseUrl: this.baseUrl,
              machineId: this.machineId,
              sendMachineHeader: false,
            }),
            anonymous: true,
          }),
        ),
      );
    }
    this.catalogClient = this.entries[0].client;
    this.cursor = 0;
    this.lastAttempted = null;
    this.lastSuccessful = null;
  }

  get credentialCount() {
    return this.anonymous ? 0 : this.entries.length;
  }

  get hasAccounts() {
    return !this.anonymous;
  }

  /**
   * Ordered attempt list for one logical request; advances the rotation cursor.
   * `needsVision` puts accounts whose backend can read images first, so an
   * image turn does not spend a failed attempt on a text-only account.
   */
  attempts({ needsVision = false } = {}) {
    return this.#ordered({ advance: true, needsVision });
  }

  /** The account a new request would try first, without advancing rotation. */
  peek() {
    return this.#ordered()[0] ?? null;
  }

  /** Account whose balance best describes recent spend (last success, else next). */
  reportEntry() {
    return this.lastSuccessful ?? this.peek() ?? this.entries[0] ?? null;
  }

  markAttempt(entry) {
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    this.lastAttempted = entry;
  }

  /** Remember whether this account's backend can read images. */
  markVision(entry, capable) {
    if (!entry) return;
    entry.visionCapable = capable === true;
  }

  markSuccess(entry) {
    if (!entry) return;
    entry.cooldownUntil = 0;
    entry.lastSuccessAt = Date.now();
    this.lastSuccessful = entry;
  }

  /**
   * Record an upstream failure. Returns whether another account should be
   * tried and the cooldown length applied. `check_in_refused` is account-
   * specific quota bookkeeping, not a bad key: chat still works, so it neither
   * triggers failover nor cools the account down.
   */
  markFailure(entry, failure = {}) {
    if (!entry) return { retryable: false, cooldownMs: 0 };
    const status = Number(failure.status) || 0;
    const code = failure.body?.error?.code ?? failure.body?.code ?? null;
    const message = failure.message ?? failure.body?.error?.message ?? null;
    entry.lastFailure = {
      at: Date.now(),
      status,
      code: typeof code === "string" ? code : null,
      message: typeof message === "string" ? message.slice(0, 300) : null,
    };

    if (status === 403 && code === "check_in_refused") {
      return { retryable: false, cooldownMs: 0 };
    }

    let cooldownMs = 0;
    let retryable = false;
    if (status === 0) {
      retryable = true;
      cooldownMs = UPSTREAM_COOLDOWN_MS;
    } else if (status === 401) {
      retryable = true;
      cooldownMs = AUTH_COOLDOWN_MS;
    } else if (status === 402) {
      retryable = true;
      cooldownMs = PAYMENT_COOLDOWN_MS;
    } else if (status === 403) {
      retryable = true;
      cooldownMs = AUTH_COOLDOWN_MS;
    } else if (status === 400 && isAccountScopedRejection(failure)) {
      // DeepAI rejected the *installation* (e.g. "This request is not one
      // DeepAI Code sends") rather than the payload. Another account has a
      // different instance id, so it can succeed where this one is refused.
      retryable = true;
      cooldownMs = AUTH_COOLDOWN_MS;
    } else if (status === 429) {
      retryable = true;
      const daily = /today|daily|per day/i.test(message ?? "");
      cooldownMs = parseRetryAfter(failure.retryAfter) || (daily ? DAILY_COOLDOWN_MS : RATE_COOLDOWN_MS);
    } else if (RETRYABLE_STATUS.has(status) || status >= 500) {
      retryable = true;
      cooldownMs = UPSTREAM_COOLDOWN_MS;
    }

    if (retryable && cooldownMs > 0) {
      entry.cooldownUntil = Math.max(entry.cooldownUntil, Date.now() + cooldownMs);
    }
    return { retryable, cooldownMs };
  }

  applyCheckInBlock(blockedUntil, now = Date.now()) {
    if (typeof blockedUntil !== "number" || blockedUntil <= now) return;
    for (const entry of this.entries) {
      if ("checkInBlockedUntil" in entry.client) {
        entry.client.checkInBlockedUntil = Math.max(entry.client.checkInBlockedUntil ?? 0, blockedUntil);
      }
    }
  }

  describe(now = Date.now()) {
    return this.entries.map((entry) => ({
      label: entry.label,
      fingerprint: entry.fingerprint,
      anonymous: entry.anonymous,
      vision_capable: entry.visionCapable === true ? true : entry.visionCapable === false ? false : null,
      machine_pinned: entry.machinePinned === true,
      available: entry.anonymous || entry.cooldownUntil <= now,
      cooldown_until: entry.cooldownUntil > now ? entry.cooldownUntil : null,
      last_used_at: entry.lastUsedAt || null,
      last_success_at: entry.lastSuccessAt || null,
      last_failure: entry.lastFailure,
    }));
  }

  #ordered({ advance = false, needsVision = false } = {}) {
    const now = Date.now();
    let order;
    if (this.strategy === "rotate") {
      const start = this.cursor % this.entries.length;
      order = [...this.entries.slice(start), ...this.entries.slice(0, start)];
      if (advance) this.cursor = (this.cursor + 1) % this.entries.length;
    } else {
      order = [...this.entries];
    }
    if (needsVision) {
      // Stable partition: vision-capable accounts (or unknown ones) first.
      order = [
        ...order.filter((entry) => entry.visionCapable !== false),
        ...order.filter((entry) => entry.visionCapable === false),
      ];
    }

    const ready = [];
    const cooling = [];
    for (const entry of order) {
      // Anonymous has no credential to reject; treat it as always available.
      if (entry.anonymous || entry.cooldownUntil <= now) ready.push(entry);
      else cooling.push(entry);
    }
    cooling.sort((left, right) => left.cooldownUntil - right.cooldownUntil);
    return [...ready, ...cooling];
  }
}

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PRODUCTION_BASE_URL = "https://api.deepai.org";

export const DEFAULT_CONFIG = Object.freeze({
  apiKey: "",
  accounts: Object.freeze([]),
  accountStrategy: "failover",
  token: "",
  host: "127.0.0.1",
  port: 8787,
  baseUrl: PRODUCTION_BASE_URL,
});

export const ACCOUNT_STRATEGIES = Object.freeze(["failover", "rotate"]);

export function normalizeAccountStrategy(value, fallback = "failover") {
  if (typeof value !== "string") return fallback;
  const text = value.trim().toLowerCase();
  if (text === "round-robin" || text === "roundrobin" || text === "rr") return "rotate";
  return ACCOUNT_STRATEGIES.includes(text) ? text : fallback;
}

/**
 * Accept `[{ label?, apiKey }]` or bare key strings. Duplicate keys collapse
 * into one account; labels are made unique so the pool can be identified.
 */
export function normalizeAccountList(value, source = "accounts") {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${source} must be an array of accounts.`);
  const accounts = [];
  const keys = new Set();
  const labels = new Set();
  for (const [index, entry] of value.entries()) {
    const apiKey =
      typeof entry === "string"
        ? entry.trim()
        : typeof entry?.apiKey === "string"
          ? entry.apiKey.trim()
          : "";
    if (!apiKey) throw new ConfigError(`${source}[${index}] must include a non-empty apiKey.`);
    if (/[\r\n]/.test(apiKey)) throw new ConfigError(`${source}[${index}] apiKey contains invalid characters.`);
    if (keys.has(apiKey)) continue;
    keys.add(apiKey);
    const rawLabel = typeof entry === "object" && typeof entry.label === "string" ? entry.label.trim() : "";
    let label = (rawLabel || `account-${index + 1}`).slice(0, 64);
    let suffix = 2;
    while (labels.has(label)) label = `${label.slice(0, 60)}-${suffix++}`;
    labels.add(label);
    const account = { label, apiKey };
    if (typeof entry === "object") {
      if (typeof entry.sendMachineHeader === "boolean") account.sendMachineHeader = entry.sendMachineHeader;
      if (typeof entry.visionCapable === "boolean") account.visionCapable = entry.visionCapable;
      if (typeof entry.machineId === "string" && entry.machineId.trim()) {
        account.machineId = entry.machineId.trim();
      }
    }
    accounts.push(account);
  }
  return accounts;
}

function parseAccountsEnv(value, source) {
  const text = value?.trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ConfigError(`${source} is not valid JSON.`);
    }
    return normalizeAccountList(parsed, source);
  }
  return normalizeAccountList(
    text
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean),
    source,
  );
}

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export function configDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "deepai2api");
}

export function configPath(env = process.env) {
  return join(configDir(env), "config.json");
}

function isLoopbackBaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function validateBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) throw new ConfigError("baseUrl must be a non-empty URL.");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`baseUrl is not a valid URL: ${value}`);
  }
  if (url.username || url.password) throw new ConfigError("baseUrl must not contain credentials.");
  if (url.pathname !== "/" || url.search || url.hash) throw new ConfigError("baseUrl must be an origin without a path.");
  if (url.protocol !== "https:" && !isLoopbackBaseUrl(value)) {
    throw new ConfigError("baseUrl must use https:// (http:// is only allowed for loopback test servers).");
  }
  return url.origin;
}

function parsePort(value, source) {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`Invalid ${source}: expected a port between 1 and 65535.`);
  }
  return port;
}

function readConfigFile(env) {
  const file = configPath(env);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return {};
    throw new ConfigError(`Could not read config file ${file}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(`Config file ${file} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`Config file ${file} must contain a JSON object.`);
  }
  return parsed;
}

/**
 * Resolve configuration from the config file, then environment overrides.
 * CLI flags are applied by the caller on top of this result.
 */
export function loadConfig(env = process.env) {
  const file = readConfigFile(env);
  const config = { ...DEFAULT_CONFIG };

  if (typeof file.apiKey === "string") config.apiKey = file.apiKey.trim();
  if (file.accounts !== undefined) config.accounts = normalizeAccountList(file.accounts, "accounts");
  if (file.accountStrategy !== undefined) {
    if (typeof file.accountStrategy !== "string") throw new ConfigError("accountStrategy must be a string.");
    config.accountStrategy = normalizeAccountStrategy(file.accountStrategy, "");
    if (!config.accountStrategy) {
      throw new ConfigError(`accountStrategy must be one of: ${ACCOUNT_STRATEGIES.join(", ")}.`);
    }
  }
  if (typeof file.token === "string") config.token = file.token;
  if (typeof file.host === "string" && file.host.trim()) config.host = file.host.trim();
  if (file.port !== undefined) config.port = parsePort(file.port, "config port");
  if (file.baseUrl !== undefined) config.baseUrl = validateBaseUrl(file.baseUrl);

  const envApiKey = env.DEEPAI_API_KEY?.trim();
  if (envApiKey) config.apiKey = envApiKey;
  if (env.DEEPAI2API_ACCOUNTS !== undefined) {
    config.accounts = parseAccountsEnv(env.DEEPAI2API_ACCOUNTS, "DEEPAI2API_ACCOUNTS");
  }
  if (env.DEEPAI2API_ACCOUNT_STRATEGY !== undefined) {
    config.accountStrategy = normalizeAccountStrategy(env.DEEPAI2API_ACCOUNT_STRATEGY, "");
    if (!config.accountStrategy) {
      throw new ConfigError(`DEEPAI2API_ACCOUNT_STRATEGY must be one of: ${ACCOUNT_STRATEGIES.join(", ")}.`);
    }
  }
  const envToken = env.DEEPAI2API_TOKEN;
  if (envToken !== undefined) config.token = envToken;
  const envHost = env.DEEPAI2API_HOST?.trim();
  if (envHost) config.host = envHost;
  const envPort = env.DEEPAI2API_PORT?.trim();
  if (envPort) config.port = parsePort(envPort, "DEEPAI2API_PORT");
  const envBaseUrl = env.DEEPAI2API_BASE_URL?.trim();
  if (envBaseUrl) config.baseUrl = validateBaseUrl(envBaseUrl);

  if (config.apiKey && /[\r\n]/.test(config.apiKey)) throw new ConfigError("DeepAI API key contains invalid characters.");
  if (config.token && /[\r\n]/.test(config.token)) throw new ConfigError("Server token contains invalid characters.");
  return config;
}

export function readStoredConfig(env = process.env) {
  return readConfigFile(env);
}

export function saveConfig(patch, env = process.env) {
  const file = configPath(env);
  const current = readConfigFile(env);
  const next = { ...current, ...patch };
  if (next.accounts !== undefined) next.accounts = normalizeAccountList(next.accounts, "accounts");
  if (next.accountStrategy !== undefined) {
    const strategy = normalizeAccountStrategy(next.accountStrategy, "");
    if (!strategy) {
      throw new ConfigError(`accountStrategy must be one of: ${ACCOUNT_STRATEGIES.join(", ")}.`);
    }
    next.accountStrategy = strategy;
  }
  for (const key of Object.keys(next)) {
    if (next[key] === undefined || next[key] === null) delete next[key];
  }
  if (next.port !== undefined) next.port = parsePort(next.port, "config port");
  if (next.baseUrl !== undefined) next.baseUrl = validateBaseUrl(next.baseUrl);
  for (const key of ["apiKey", "token", "host"]) {
    if (next[key] !== undefined && typeof next[key] !== "string") {
      throw new ConfigError(`Config field ${key} must be a string.`);
    }
  }
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
  chmodSync(file, 0o600);
  return next;
}

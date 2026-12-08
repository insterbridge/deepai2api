import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PROVIDER_ID = "deepai";
export const PLUGIN_VERSION = "0.1.0";
export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";

function configDir(env) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "deepai2api");
}

function readConfigFile(env) {
  try {
    const value = JSON.parse(readFileSync(join(configDir(env), "config.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function clientHost(host) {
  if (host === "0.0.0.0" || host === "::" || host === "*") return "127.0.0.1";
  if (host === "::1") return "[::1]";
  return host;
}

function numeric(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 65535 ? number : fallback;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function normalizeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The plugin connects to the deepai2api HTTP server, not to DeepAI directly.
 * It reads only the local bind address and local bearer token from the
 * deepai2api config; the DeepAI API key never enters the extension process.
 */
export function readPluginConfig(env = process.env) {
  const file = readConfigFile(env);
  const host = env.DEEPAI2API_HOST?.trim() || (typeof file.host === "string" ? file.host : "") || "127.0.0.1";
  const port = numeric(env.DEEPAI2API_PORT?.trim() || file.port, 8787);
  const explicitUrl = env.DEEPAI2API_URL?.trim();
  const url = normalizeUrl(explicitUrl || `http://${clientHost(host)}:${port}`) || DEFAULT_SERVER_URL;
  const parsedUrl = new URL(url);
  const parsedPort = numeric(parsedUrl.port, parsedUrl.protocol === "https:" ? 443 : 80);
  const token =
    env.DEEPAI2API_TOKEN !== undefined
      ? env.DEEPAI2API_TOKEN
      : typeof file.token === "string"
        ? file.token
        : "";
  const stateDir = env.DEEPAI2API_STATE_DIR?.trim() || join(homedir(), ".omp", "agent");
  const usageTtlMs = positiveInteger(env.DEEPAI2API_USAGE_TTL_MS, 60_000);
  return {
    url,
    host: parsedUrl.hostname.replace(/^\[|\]$/g, ""),
    port: parsedPort,
    token,
    stateDir,
    modelsPath: join(stateDir, "deepai-models.json"),
    footerStatePath: join(stateDir, "deepai-footer.json"),
    serverLogPath: join(stateDir, "deepai2api-server.log"),
    autoStart: env.DEEPAI2API_AUTOSTART !== "0",
    usageTtlMs: Math.max(5_000, usageTtlMs),
    nodeBin: env.DEEPAI2API_NODE?.trim() || "node",
    serverBin: env.DEEPAI2API_BIN?.trim() || "",
    serverHome: env.DEEPAI2API_HOME?.trim() || "",
  };
}

export function isLoopbackHost(host) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
}

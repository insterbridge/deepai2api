#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { AccountPool } from "../src/accounts.mjs";
import { createApiServer } from "../src/server.mjs";
import { runSignIn as runLoginFlow } from "../src/auth.mjs";
import {
  ACCOUNT_STRATEGIES,
  ConfigError,
  configPath,
  loadConfig,
  normalizeAccountList,
  normalizeAccountStrategy,
  readStoredConfig,
  saveConfig,
} from "../src/config.mjs";
import { DeepAIClient, fingerprintApiKey, normalizeCatalog, FALLBACK_CATALOG } from "../src/deepai.mjs";
import { modelAccessLabel } from "../src/model-format.mjs";
import { resolveMachineId } from "../src/machine.mjs";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const VERSION = packageJson.version;

const HELP = `deepai2api ${VERSION} - OpenAI-compatible API for DeepAI Code

Usage:
  deepai2api serve [options]        Start the OpenAI-compatible server
  deepai2api login [options]        Sign in or create a DeepAI account
  deepai2api set-key <key>          Save a DeepAI API key manually
  deepai2api account add <key>      Add an account to the rotation pool
  deepai2api account list           List saved accounts and the strategy
  deepai2api account remove <n>     Remove an account by label or 1-based index
  deepai2api account rename <n> <label> Rename an account by label or 1-based index
  deepai2api account set <n> --key <key>    Replace an account's API key
  deepai2api account vision <n> on|off|auto Mark whether its backend reads images
  deepai2api account machine <n> <id|--random|--inherit>
                                    Pin this account to a machine identity
  deepai2api account machine-header <n> on|off
                                    Claim daily Theos with the machine identity
  deepai2api account strategy <s>   failover | rotate
  deepai2api account clear          Remove all saved accounts
  deepai2api logout                 Remove all saved credentials
  deepai2api models [--json]        List available DeepAI models
  deepai2api --help | --version

Serve options:
  --host <host>       Bind address (default: 127.0.0.1)
  --port <port>       Port (default: 8787)
  --idle-exit-ms <ms> Stop after this many idle ms (default: 0, disabled)
  --token <token>     Require this bearer token from API clients
  --api-key <key>     DeepAI API key for this run (overrides config)
  --multimodal        Force-enable image input
  --no-multimodal     Strip image input from the catalog

With systemd socket activation, omit --host and --port: the server uses the
inherited descriptor from the socket unit and exits after 60 seconds idle.

Login options:
  --no-open           Print the sign-in URL instead of opening a browser
  --timeout <seconds> Sign-in timeout (default: 300)

Set-key / account options:
  --no-verify         Save the key without checking it with DeepAI
  --label <label>     Account label used by account list/remove

Strategy:
  failover            Use configured order; skip accounts in cooldown
  rotate              Advance one account per request

Environment:
  DEEPAI_API_KEY          DeepAI API key (single-account fallback)
  DEEPAI2API_ACCOUNTS     Comma-separated API keys or JSON account array
  DEEPAI2API_ACCOUNT_STRATEGY  failover | rotate
  DEEPAI2API_TOKEN        Bearer token required from API clients
  DEEPAI2API_HOST         Bind address
  DEEPAI2API_PORT         Port
  DEEPAI2API_BASE_URL     Upstream origin (default: https://api.deepai.org)
  DEEPAI2API_MACHINE_ID   Machine identifier override (advanced)
  DEEPAI2API_IDLE_EXIT_MS Auto-stop after this many idle ms (default: 0, disabled)
  DEEPAI2API_MULTIMODAL   1 forces image input on, 0 strips it, unset follows the catalog

Config file:
  ${configPath()}
`;

let values;
let positionals;
try {
  ({ values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      host: { type: "string" },
      port: { type: "string" },
      token: { type: "string" },
      "api-key": { type: "string" },
      multimodal: { type: "boolean" },
      "no-multimodal": { type: "boolean" },
      label: { type: "string" },
      key: { type: "string" },
      "no-open": { type: "boolean" },
      "no-verify": { type: "boolean" },
      timeout: { type: "string" },
      "idle-exit-ms": { type: "string" },
      json: { type: "boolean" },
    },
  }));
} catch (error) {
  console.error(`${error.message}\n\n${HELP}`);
  process.exit(1);
}

if (values.version) {
  console.log(VERSION);
  process.exit(0);
}

const command = positionals[0] ?? "help";

if (values.help || command === "help") {
  console.log(HELP);
  process.exit(0);
}

function parsePort(value, source) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`Invalid ${source}: expected a port between 1 and 65535.`);
  }
  return port;
}

function maskKey(apiKey) {
  const fingerprint = fingerprintApiKey(apiKey);
  return fingerprint ? `sha256:${fingerprint}...` : "none";
}

function storedAccounts() {
  const stored = readStoredConfig();
  const accounts = normalizeAccountList(stored.accounts ?? []);
  if (accounts.length === 0 && typeof stored.apiKey === "string" && stored.apiKey.trim()) {
    accounts.push({ label: "default", apiKey: stored.apiKey.trim() });
  }
  return accounts;
}

function uniqueLabel(accounts, requested) {
  const labels = new Set(accounts.map((account) => account.label));
  const base = requested?.trim() || `account-${accounts.length + 1}`;
  let label = base.slice(0, 64);
  let suffix = 2;
  while (labels.has(label)) label = `${base.slice(0, 60)}-${suffix++}`;
  return label;
}

function storeAccountKey(apiKey, label) {
  const key = apiKey.trim();
  if (!key) throw new ConfigError("The API key is empty.");
  if (/[\r\n]/.test(key)) throw new ConfigError("The API key contains invalid characters.");
  const accounts = storedAccounts();
  const existing = accounts.findIndex((account) => account.apiKey === key);
  if (existing >= 0) {
    if (label?.trim()) {
      accounts[existing].label = uniqueLabel(
        accounts.filter((_, index) => index !== existing),
        label,
      );
    }
    saveConfig({ accounts, apiKey: "" }, process.env);
    return { account: accounts[existing], replaced: true };
  }
  const account = { label: uniqueLabel(accounts, label), apiKey: key };
  accounts.push(account);
  saveConfig({ accounts, apiKey: "" }, process.env);
  return { account, replaced: false };
}

function printReloadHint() {
  console.log("Apply to a running server: systemctl --user reload deepai2api.service (or kill -HUP <pid>).");
}

function printAccounts(accounts, strategy) {
  console.log(`Strategy: ${strategy}`);
  if (accounts.length === 0) {
    console.log("No saved accounts. Anonymous free-tier traffic will be used.");
    return;
  }
  const rows = accounts.map((account, index) => [String(index + 1), account.label, maskKey(account.apiKey)]);
  const header = ["#", "LABEL", "KEY"];
  const widths = header.map((value, index) => Math.max(value.length, ...rows.map((row) => row[index].length)));
  const line = (row) => row.map((value, index) => value.padEnd(widths[index])).join("  ").trimEnd();
  console.log(line(header));
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) console.log(line(row));
}

function poolAccountsFor(config, overrideKey = "") {
  if (overrideKey) return [{ label: "cli", apiKey: overrideKey }];
  if (config.accounts.length > 0) return config.accounts;
  if (config.apiKey) return [{ label: "default", apiKey: config.apiKey }];
  return [];
}

function systemdActivation(env = process.env) {
  let listenFds;
  let listenPid;
  try {
    listenFds = Number(env.LISTEN_FDS ?? "0");
    listenPid = Number(env.LISTEN_PID ?? "0");
  } catch {
    return null;
  }
  if (!Number.isInteger(listenFds) || listenFds < 1 || listenPid !== process.pid) return null;
  return { fd: 3 };
}

function printModels(models, { json = false } = {}) {
  if (json) {
    console.log(JSON.stringify(models, null, 2));
    return;
  }
  const header = ["ID", "NAME", "CONTEXT", "MAX OUT", "ACCESS"];
  const rows = models.map((model) => [
    model.id,
    model.name,
    String(model.contextWindow || "-"),
    String(model.maxTokens || "-"),
    modelAccessLabel(model),
  ]);
  const widths = header.map((value, index) =>
    Math.max(value.length, ...rows.map((row) => row[index].length)),
  );
  const line = (row) => row.map((value, index) => value.padEnd(widths[index])).join("  ").trimEnd();
  console.log(line(header));
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) console.log(line(row));
}

async function commandServe() {
  const config = loadConfig();
  if (values.host) config.host = values.host;
  if (values.port) config.port = parsePort(values.port, "--port");
  if (values.token !== undefined) config.token = values.token;
  if (values["api-key"]) config.apiKey = values["api-key"].trim();

  const machineId = resolveMachineId();
  const overrideKey = values["api-key"]?.trim();
  const poolAccounts = poolAccountsFor(config, overrideKey);
  const pool = new AccountPool({
    accounts: poolAccounts,
    strategy: config.accountStrategy,
    baseUrl: config.baseUrl,
    machineId,
  });
  const idleValue = values["idle-exit-ms"] ?? process.env.DEEPAI2API_IDLE_EXIT_MS ?? "0";
  const idleExitMs = Number(idleValue);
  if (!Number.isFinite(idleExitMs) || idleExitMs < 0) {
    throw new ConfigError("Invalid idle-exit-ms: expected a non-negative number.");
  }
  let closing = false;
  const activation = systemdActivation();
  const server = createApiServer({
    pool,
    token: config.token,
    version: VERSION,
    multimodal: values["no-multimodal"] || process.env.DEEPAI2API_MULTIMODAL === "0"
      ? false
      : values.multimodal || process.env.DEEPAI2API_MULTIMODAL === "1"
        ? true
        : null,
    idleExitMs,
    onIdle: () => {
      if (closing) return;
      closing = true;
      console.log(`  Idle for ${Math.max(0, Math.round(idleExitMs / 1000))}s; stopping deepai2api.`);
      const force = setTimeout(() => process.exit(0), 3_000);
      force.unref?.();
      server.close(() => process.exit(0));
    },
  });

  if (activation) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ fd: activation.fd }, resolve);
    }).catch((error) => {
      throw new ConfigError(`Could not use the systemd socket: ${error.message}`);
    });
  } else {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, resolve);
    }).catch((error) => {
      if (error?.code === "EADDRINUSE") {
        throw new ConfigError(`Port ${config.port} is already in use.`);
      }
      throw error;
    });
  }



  const shownHost =
    config.host === "0.0.0.0" || config.host === "::"
      ? "127.0.0.1"
      : config.host === "::1"
        ? "[::1]"
        : config.host;
  console.log(`deepai2api ${VERSION}`);
  console.log(`  OpenAI-compatible endpoint: http://${shownHost}:${config.port}/v1`);
  console.log(`  DeepAI upstream:            ${config.baseUrl}`);
  if (pool.hasAccounts) {
    const labels = pool
      .describe()
      .map((entry) => `${entry.label} (${entry.fingerprint ?? "anonymous"})`)
      .join(", ");
    console.log(`  DeepAI accounts:            ${pool.credentialCount} [${pool.strategy}] ${labels}`);
  } else {
    console.log(`  DeepAI account:             anonymous free tier (glm-5.3-flash only)`);
  }
  console.log(`  Client authentication:      ${config.token ? "bearer token required" : "disabled"}`);
  if (idleExitMs > 0) console.log(`  Auto-stop:                  after ${Math.round(idleExitMs / 1000)}s idle`);
  if (activation) console.log(`  Socket activation:        ${config.host}:${config.port} (systemd fd ${activation.fd})`);
  if (!config.token && !/^(127\.0\.0\.1|localhost|::1|\[::1\])$/.test(config.host)) {
    console.warn(
      "  WARNING: the server is reachable beyond this machine without a token; anyone who can reach it can spend your DeepAI quota.",
    );
  }
  console.log("  Press Ctrl+C to stop.");

  const reload = () => {
    try {
      const fresh = loadConfig();
      pool.replace(poolAccountsFor(fresh, overrideKey), fresh.accountStrategy);
      console.log(`  Accounts reloaded:          ${pool.credentialCount} [${pool.strategy}]`);
    } catch (error) {
      console.error(`  Account reload failed:      ${error?.message ?? error}`);
    }
  };
  process.on("SIGHUP", reload);

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function commandLogin() {
  const config = loadConfig();
  const timeoutSeconds = values.timeout ? Number(values.timeout) : 300;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new ConfigError("Invalid --timeout: expected a positive number of seconds.");
  }
  const credentials = await runLoginFlow({
    baseUrl: config.baseUrl,
    openBrowser: values["no-open"] ? async () => {} : undefined,
    timeoutMs: timeoutSeconds * 1000,
    save: (result) => {
      storeAccountKey(result.apiKey, values.label);
    },
  });
  console.log(`Signed in as ${credentials.username || "DeepAI user"}${credentials.isPro ? " (Pro)" : " (free)"}.`);
  console.log(`API key saved to ${configPath()} (${maskKey(credentials.apiKey)}).`);
}

async function commandSetKey() {
  const key = positionals[1]?.trim();
  if (!key) throw new ConfigError("Usage: deepai2api set-key <key>");
  if (/[\r\n]/.test(key)) throw new ConfigError("The API key contains invalid characters.");
  const config = loadConfig();
  if (!values["no-verify"]) {
    const client = new DeepAIClient({
      apiKey: key,
      baseUrl: config.baseUrl,
      machineId: resolveMachineId(),
    });
    await client.getAllowance({ signal: AbortSignal.timeout(15_000) }).catch((error) => {
      throw new ConfigError(`DeepAI rejected the key: ${error?.body?.error?.message ?? error.message}`);
    });
    console.log("Key verified with DeepAI.");
  }
  const stored = storeAccountKey(key, values.label);
  console.log(
    `${stored.replaced ? "Updated" : "Added"} account '${stored.account.label}' in ${configPath()} (${maskKey(key)}).`,
  );
}

async function commandAccount() {
  const action = (positionals[1] ?? "list").trim().toLowerCase();
  if (action === "add") {
    const key = positionals[2]?.trim();
    if (!key) throw new ConfigError("Usage: deepai2api account add <key> [--label <label>]");
    const config = loadConfig();
    if (!values["no-verify"]) {
      const client = new DeepAIClient({
        apiKey: key,
        baseUrl: config.baseUrl,
        machineId: resolveMachineId(),
      });
      await client.getAllowance({ signal: AbortSignal.timeout(15_000) }).catch((error) => {
        throw new ConfigError(`DeepAI rejected the key: ${error?.body?.error?.message ?? error.message}`);
      });
      console.log("Key verified with DeepAI.");
    }
    const stored = storeAccountKey(key, values.label);
    console.log(
      `${stored.replaced ? "Updated" : "Added"} account '${stored.account.label}' (${maskKey(key)}).`,
    );
    printAccounts(storedAccounts(), readStoredConfig().accountStrategy ?? "failover");
    printReloadHint();
    return;
  }

  if (action === "list") {
    const stored = readStoredConfig();
    printAccounts(storedAccounts(), normalizeAccountStrategy(stored.accountStrategy ?? "failover"));
    return;
  }

  if (action === "rename") {
    const target = positionals[2]?.trim();
    const wanted = positionals[3]?.trim();
    if (!target || !wanted) throw new ConfigError("Usage: deepai2api account rename <label|index> <new-label>");
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const at = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (at < 0 || at >= accounts.length) {
      throw new ConfigError(`No account matches '${target}'.`);
    }
    const others = accounts.filter((_, i) => i !== at);
    accounts[at].label = uniqueLabel(others, wanted);
    saveConfig({ accounts, apiKey: "" }, process.env);
    console.log(`Renamed account to '${accounts[at].label}'.`);
    printAccounts(accounts, readStoredConfig().accountStrategy ?? "failover");
    printReloadHint();
    return;
  }

  if (action === "set") {
    const target = positionals[2]?.trim();
    const key = values.key?.trim();
    if (!target || !key) throw new ConfigError("Usage: deepai2api account set <label|index> --key <apiKey>");
    if (/[\r\n]/.test(key)) throw new ConfigError("The API key contains invalid characters.");
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const at = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (at < 0 || at >= accounts.length) throw new ConfigError(`No account matches '${target}'.`);
    accounts[at].apiKey = key;
    saveConfig({ accounts, apiKey: "" }, process.env);
    console.log(`Updated the key for '${accounts[at].label}' (${maskKey(key)}).`);
    printReloadHint();
    return;
  }

  if (action === "vision") {
    const target = positionals[2]?.trim();
    const mode = (positionals[3] ?? "").trim().toLowerCase();
    if (!target || !["on", "off", "auto"].includes(mode)) {
      throw new ConfigError("Usage: deepai2api account vision <label|index> on|off|auto");
    }
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const at = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (at < 0 || at >= accounts.length) throw new ConfigError(`No account matches '${target}'.`);
    if (mode === "auto") delete accounts[at].visionCapable;
    else accounts[at].visionCapable = mode === "on";
    saveConfig({ accounts, apiKey: "" }, process.env);
    console.log(`'${accounts[at].label}' vision capability: ${mode}.`);
    printReloadHint();
    return;
  }

  if (action === "machine") {
    const target = positionals[2]?.trim();
    const value = positionals[3]?.trim();
    if (!target || !value) {
      throw new ConfigError("Usage: deepai2api account machine <label|index> <machineId|--random|--inherit>");
    }
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const at = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (at < 0 || at >= accounts.length) throw new ConfigError(`No account matches '${target}'.`);
    if (value === "--inherit") {
      delete accounts[at].machineId;
      console.log(`'${accounts[at].label}' now uses the host machine id.`);
    } else {
      const machineId = value === "--random" ? randomUUID() : value;
      if (/[\r\n]/.test(machineId)) throw new ConfigError("The machine id contains invalid characters.");
      accounts[at].machineId = machineId;
      console.log(`'${accounts[at].label}' pinned to machine ${fingerprintApiKey(machineId) ? "sha256:" + fingerprintApiKey(machineId) : "custom"}.`);
    }
    saveConfig({ accounts, apiKey: "" }, process.env);
    printReloadHint();
    return;
  }

  if (action === "machine-header") {
    const target = positionals[2]?.trim();
    const mode = (positionals[3] ?? "").trim().toLowerCase();
    if (!target || !["on", "off"].includes(mode)) {
      throw new ConfigError("Usage: deepai2api account machine-header <label|index> on|off");
    }
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const at = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (at < 0 || at >= accounts.length) throw new ConfigError(`No account matches '${target}'.`);
    accounts[at].sendMachineHeader = mode === "on";
    saveConfig({ accounts, apiKey: "" }, process.env);
    console.log(`'${accounts[at].label}' machine header: ${mode}.`);
    printReloadHint();
    return;
  }

  if (action === "remove") {
    const target = positionals[2]?.trim();
    if (!target) throw new ConfigError("Usage: deepai2api account remove <label|index>");
    const accounts = storedAccounts();
    const numeric = Number(target);
    const index = Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1;
    const removeAt = index >= 0 ? index : accounts.findIndex((account) => account.label === target);
    if (removeAt < 0 || removeAt >= accounts.length) {
      throw new ConfigError(`No account matches '${target}'.`);
    }
    const [removed] = accounts.splice(removeAt, 1);
    saveConfig({ accounts, apiKey: "" }, process.env);
    console.log(`Removed account '${removed.label}'.`);
    if (accounts.length === 0) console.log("No accounts remain; anonymous free-tier traffic will be used.");
    printReloadHint();
    return;
  }

  if (action === "strategy") {
    const strategy = normalizeAccountStrategy(positionals[2] ?? "", "");
    if (!strategy) throw new ConfigError(`Usage: deepai2api account strategy <${ACCOUNT_STRATEGIES.join("|")}>`);
    saveConfig({ accountStrategy: strategy }, process.env);
    console.log(`Account strategy set to '${strategy}'.`);
    printReloadHint();
    return;
  }

  if (action === "clear") {
    saveConfig({ accounts: [], apiKey: "" }, process.env);
    console.log("All saved accounts removed; anonymous free-tier traffic will be used.");
    printReloadHint();
    return;
  }

  throw new ConfigError(
    `Unknown account action: ${action}\nUsage: deepai2api account add|list|remove|rename|set|vision|machine|machine-header|strategy|clear`,
  );
}

function commandLogout() {
  saveConfig({ apiKey: "", accounts: [] }, process.env);
  console.log("Saved DeepAI credentials removed. Anonymous free-tier traffic will be used.");
}

async function commandModels() {
  const config = loadConfig();
  const apiKey =
    values["api-key"]?.trim() || config.accounts[0]?.apiKey || config.apiKey;
  const client = new DeepAIClient({
    apiKey,
    baseUrl: config.baseUrl,
    machineId: resolveMachineId(),
  });
  let catalog;
  try {
    catalog = normalizeCatalog(await client.listModels({ signal: AbortSignal.timeout(15_000) }));
  } catch (error) {
    console.error(`Could not load the live catalog (${error.message}); showing the bundled fallback.`);
    catalog = FALLBACK_CATALOG;
  }
  printModels(catalog.models, { json: Boolean(values.json) });
  if (!values.json) {
    console.log("\nTypical cost per request; longer tasks use more. Unmetered models never spend Theos.");
    if (catalog.default) console.log(`Default model: ${catalog.default}`);
  }
}

async function main() {
  switch (command) {
    case "serve":
      await commandServe();
      return;
    case "login":
      await commandLogin();
      return;
    case "set-key":
      await commandSetKey();
      return;
    case "account":
      await commandAccount();
      return;
    case "logout":
      commandLogout();
      return;
    case "models":
      await commandModels();
      return;
    default:
      throw new ConfigError(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main().catch((error) => {
  if (error instanceof ConfigError || error?.name === "SignInError") {
    console.error(error.message);
  } else {
    console.error(error?.stack ?? error);
  }
  process.exit(1);
});

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { isLoopbackHost } from "./config.js";

export function serverBinCandidates(config, pluginRoot) {
  const candidates = [];
  if (config.serverBin) candidates.push(config.serverBin);
  if (config.serverHome) candidates.push(resolve(config.serverHome, "bin/deepai2api.mjs"));
  candidates.push(resolve(pluginRoot, "server/bin/deepai2api.mjs"));
  candidates.push(resolve(pluginRoot, "bin/deepai2api.mjs"));
  candidates.push(resolve(pluginRoot, "../bin/deepai2api.mjs"));
  candidates.push(resolve(process.cwd(), "bin/deepai2api.mjs"));
  return [...new Set(candidates)];
}

export function findServerBin(config, pluginRoot) {
  return serverBinCandidates(config, pluginRoot).find((candidate) => existsSync(candidate)) ?? null;
}

export function serverCommand(config, pluginRoot) {
  const bin = findServerBin(config, pluginRoot);
  if (!bin) {
    const tried = serverBinCandidates(config, pluginRoot).join(", ");
    throw new Error(`deepai2api server not found. Set DEEPAI2API_BIN or DEEPAI2API_HOME. Tried: ${tried}`);
  }
  return { bin, command: config.nodeBin, args: [bin, "serve", "--host", config.host, "--port", String(config.port)] };
}

export async function waitForHealth(client, { timeoutMs = 10_000, intervalMs = 250, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const health = await client.health({ signal });
    if (health.ok) return health;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  return null;
}

/**
 * Reuse a running deepai2api server. If none is listening and the URL is
 * loopback, start the project's server as a detached process and wait for it.
 * The DeepAI API key stays in the server's own config; the plugin never sees it.
 */
export async function ensureServer(client, config, pluginRoot, { signal } = {}) {
  const existing = await client.health({ signal });
  if (existing.ok) return { started: false, health: existing };

  if (!config.autoStart) {
    throw new Error(`deepai2api is not reachable at ${config.url} (autostart disabled).`);
  }
  if (!isLoopbackHost(config.host)) {
    throw new Error(`deepai2api is not reachable at ${config.url}; autostart only works for a loopback server.`);
  }

  const { bin, command, args } = serverCommand(config, pluginRoot);
  let logFd = null;
  try {
    mkdirSync(dirname(config.serverLogPath), { recursive: true, mode: 0o700 });
    logFd = openSync(config.serverLogPath, "a");
  } catch {
    logFd = null;
  }
  const child = spawn(command, args, {
    cwd: resolve(bin, "..", ".."),
    detached: true,
    stdio: ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
    env: process.env,
  });
  child.unref();
  if (logFd !== null) {
    try {
      closeSync(logFd);
    } catch {
      // The child owns its duplicate; a close failure here is harmless.
    }
  }
  child.on("error", () => {});

  const health = await waitForHealth(client, { signal, timeoutMs: 12_000 });
  if (!health) {
    throw new Error(
      `Started deepai2api (pid ${child.pid ?? "?"}) but it did not become healthy at ${config.url}. See ${config.serverLogPath}.`,
    );
  }
  return { started: true, pid: child.pid ?? null, bin, health };
}

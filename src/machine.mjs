import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { configDir } from "./config.mjs";

/**
 * DeepAI Code grants free daily usage per machine. The client sends only a
 * SHA-256 digest of a stable machine identifier, never the raw value.
 *
 * The desktop app reads IOPlatformUUID (macOS), the SMBIOS UUID (Windows), or
 * MachineGuid. On Linux the closest stable equivalent is /etc/machine-id.
 * When none is available (or on unsupported platforms) a random identifier is
 * generated once and persisted with owner-only permissions.
 */
export function resolveMachineId({
  env = process.env,
  stateDir = configDir(env),
  readFile = readFileSync,
} = {}) {
  const override = env.DEEPAI2API_MACHINE_ID?.trim();
  if (override) return override;

  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const value = readFile(file, "utf8").trim();
      if (value) return value;
    } catch {
      // File is absent on this platform; try the next source.
    }
  }

  const file = join(stateDir, "machine-id");
  try {
    const value = readFile(file, "utf8").trim();
    if (value) return value;
  } catch {
    // Not generated yet.
  }

  const value = randomUUID();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${value}\n`, { mode: 0o600, flag: "wx" });
  return value;
}

export function machineHeaderValue(machineId) {
  return createHash("sha256").update(machineId).digest("hex");
}

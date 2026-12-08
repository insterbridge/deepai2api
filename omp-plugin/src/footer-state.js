import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function loadFooterEnabled(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value?.enabled !== false;
  } catch {
    return true;
  }
}

export function saveFooterEnabled(path, enabled) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ enabled }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    return true;
  } catch {
    return false;
  }
}

export function resolveFooterToggle(args, current) {
  const value = String(args ?? "").trim().toLowerCase();
  if (!value) return { action: "toggle", enabled: !current };
  if (["on", "enable", "true", "1"].includes(value)) return { action: "set", enabled: true };
  if (["off", "disable", "false", "0"].includes(value)) return { action: "set", enabled: false };
  if (["status", "show"].includes(value)) return { action: "status" };
  return { action: "invalid" };
}

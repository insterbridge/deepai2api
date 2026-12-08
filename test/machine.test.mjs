import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { machineHeaderValue, resolveMachineId } from "../src/machine.mjs";

function mockReadFile(path, encoding) {
  if (path === "/etc/machine-id" || path === "/var/lib/dbus/machine-id") {
    const error = new Error("ENOENT");
    error.code = "ENOENT";
    throw error;
  }
  return readFileSync(path, encoding);
}

test("machine id is generated once, persisted, and hashed for the header", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "deepai2api-machine-"));
  const first = resolveMachineId({ env: {}, stateDir, readFile: mockReadFile });
  const second = resolveMachineId({ env: {}, stateDir, readFile: mockReadFile });
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(second, first);
  assert.equal(statSync(join(stateDir, "machine-id")).mode & 0o777, 0o600);
  assert.equal(
    machineHeaderValue(first),
    createHash("sha256").update(first).digest("hex"),
  );
});

test("DEEPAI2API_MACHINE_ID overrides system identifiers", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "deepai2api-machine-"));
  const id = resolveMachineId({
    env: { DEEPAI2API_MACHINE_ID: " custom-machine " },
    stateDir,
    readFile: mockReadFile,
  });
  assert.equal(id, "custom-machine");
});

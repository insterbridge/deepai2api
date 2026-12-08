import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadFooterEnabled, resolveFooterToggle, saveFooterEnabled } from "../src/footer-state.js";

test("footer state defaults to on and persists toggles", () => {
  const path = join(mkdtempSync(join(tmpdir(), "deepai-footer-")), "plugin-footers.json");
  assert.equal(loadFooterEnabled(path), true);
  assert.equal(saveFooterEnabled(path, false), true);
  assert.equal(loadFooterEnabled(path), false);
  assert.equal(saveFooterEnabled(path, true), true);
  assert.equal(loadFooterEnabled(path), true);
});

test("footer arguments are parsed consistently", () => {
  assert.deepEqual(resolveFooterToggle("", true), { action: "toggle", enabled: false });
  assert.deepEqual(resolveFooterToggle("off", true), { action: "set", enabled: false });
  assert.deepEqual(resolveFooterToggle("ON", false), { action: "set", enabled: true });
  assert.deepEqual(resolveFooterToggle("status", false), { action: "status" });
  assert.deepEqual(resolveFooterToggle("nope", true), { action: "invalid" });
});

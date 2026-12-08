import assert from "node:assert/strict";
import test from "node:test";

import {
  AccountPool,
  normalizeStrategy,
  parseRetryAfter,
} from "../src/accounts.mjs";

function poolWith(accounts, strategy = "failover") {
  return new AccountPool({
    accounts,
    strategy,
    clientFactory: ({ apiKey }) => ({ apiKey }),
  });
}

test("strategy aliases normalize to rotate", () => {
  assert.equal(normalizeStrategy("round-robin"), "rotate");
  assert.equal(normalizeStrategy("ROTATE"), "rotate");
  assert.equal(normalizeStrategy("failover"), "failover");
  assert.equal(normalizeStrategy("nonsense"), "failover");
  assert.equal(normalizeStrategy("nonsense", ""), "");
});

test("failover prefers healthy accounts and keeps cooling ones as a last resort", () => {
  const pool = poolWith([
    { label: "a", apiKey: "key-a" },
    { label: "b", apiKey: "key-b" },
  ]);
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["a", "b"]);

  const disposition = pool.markFailure(pool.entries[0], { status: 401 });
  assert.equal(disposition.retryable, true);
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["b", "a"]);
  assert.equal(pool.describe()[0].available, false);
  assert.equal(pool.describe()[1].available, true);
});

test("rotate advances one account per attempt list while preferring healthy ones", () => {
  const pool = poolWith(
    [
      { label: "a", apiKey: "key-a" },
      { label: "b", apiKey: "key-b" },
    ],
    "rotate",
  );
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["a", "b"]);
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["b", "a"]);
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["a", "b"]);

  pool.markFailure(pool.entries[0], { status: 401 });
  assert.deepEqual(pool.attempts().map((entry) => entry.label), ["b", "a"]);
});

test("retry-after is honored for rate limits", () => {
  const pool = poolWith([{ label: "a", apiKey: "key-a" }]);
  const before = Date.now();
  pool.markFailure(pool.entries[0], { status: 429, retryAfter: "120" });
  const cooldown = pool.entries[0].cooldownUntil - before;
  assert.ok(cooldown > 115_000 && cooldown <= 125_000, `cooldown ${cooldown}`);
  assert.equal(parseRetryAfter("not-a-date"), 0);
});

test("check-in refusal is not a bad account", () => {
  const pool = poolWith([{ label: "a", apiKey: "key-a" }]);
  const entry = pool.entries[0];
  const disposition = pool.markFailure(entry, {
    status: 403,
    body: { error: { code: "check_in_refused" } },
  });
  assert.equal(disposition.retryable, false);
  assert.equal(entry.cooldownUntil, 0);
});

test("describe exposes labels and fingerprints but never keys", () => {
  const pool = poolWith([{ label: "a", apiKey: "secret-key" }]);
  const [entry] = pool.describe();
  assert.equal(entry.label, "a");
  assert.match(entry.fingerprint, /^[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(entry).includes("secret-key"), false);
});

test("daily rate limits cool the account for hours, ordinary limits for a minute", () => {
  const pool = poolWith([{ label: "a", apiKey: "key-a" }]);
  const entry = pool.entries[0];
  const before = Date.now();
  pool.markFailure(entry, {
    status: 429,
    body: { error: { code: "rate_limit_exceeded", message: "Too many requests today. Try again tomorrow." } },
  });
  assert.ok(entry.cooldownUntil - before > 5 * 60 * 60_000);

  const second = poolWith([{ label: "b", apiKey: "key-b" }]);
  const secondBefore = Date.now();
  second.markFailure(second.entries[0], {
    status: 429,
    body: { error: { code: "rate_limited", message: "Slow down." } },
  });
  assert.ok(second.entries[0].cooldownUntil - secondBefore <= 61_000);
});

test("replace swaps the pool and reset rotation state", () => {
  const pool = poolWith(
    [
      { label: "a", apiKey: "key-a" },
      { label: "b", apiKey: "key-b" },
    ],
    "failover",
  );
  pool.attempts();
  pool.replace([{ label: "c", apiKey: "key-c" }], "rotate");
  assert.equal(pool.strategy, "rotate");
  assert.deepEqual(pool.entries.map((entry) => entry.label), ["c"]);
  assert.equal(pool.lastAttempted, null);
  assert.equal(pool.credentialCount, 1);
});

test("replace keeps cooldowns for unchanged keys", () => {
  const pool = poolWith([
    { label: "a", apiKey: "key-a" },
    { label: "b", apiKey: "key-b" },
  ]);
  pool.markFailure(pool.entries[0], { status: 401 });
  const cooldown = pool.entries[0].cooldownUntil;
  pool.replace([
    { label: "a2", apiKey: "key-a" },
    { label: "c", apiKey: "key-c" },
  ]);
  assert.equal(pool.entries.find((entry) => entry.label === "a2").cooldownUntil, cooldown);
  assert.equal(pool.entries.find((entry) => entry.label === "c").cooldownUntil, 0);
});

test("an installation-scoped 400 is retryable on another account", () => {
  const pool = poolWith([{ label: "a", apiKey: "key-a" }, { label: "b", apiKey: "key-b" }]);
  const entry = pool.entries[0];
  const disposition = pool.markFailure(entry, {
    status: 400,
    body: { error: { message: "This request is not one DeepAI Code sends.", code: "invalid_request_error" } },
  });
  assert.equal(disposition.retryable, true);
  assert.ok(entry.cooldownUntil > Date.now());
  assert.deepEqual(pool.attempts().map((e) => e.label), ["b", "a"]);
});

test("a payload-shaped 400 is not retried on another account", () => {
  const pool = poolWith([{ label: "a", apiKey: "key-a" }, { label: "b", apiKey: "key-b" }]);
  const disposition = pool.markFailure(pool.entries[0], {
    status: 400,
    body: { error: { message: "Invalid model id.", code: "invalid_model" } },
  });
  assert.equal(disposition.retryable, false);
});

test("an account can pin its own machine identity", () => {
  const seen = [];
  const pool = new AccountPool({
    accounts: [
      { label: "pinned", apiKey: "k1", machineId: "machine-a" },
      { label: "inherits", apiKey: "k2" },
    ],
    machineId: "host-machine",
    clientFactory: ({ machineId, apiKey }) => {
      seen.push({ apiKey, machineId });
      return { apiKey, machineId };
    },
  });
  assert.deepEqual(seen, [
    { apiKey: "k1", machineId: "machine-a" },
    { apiKey: "k2", machineId: "host-machine" },
  ]);
  const described = pool.describe();
  assert.equal(described.find((e) => e.label === "pinned").machine_pinned, true);
  assert.equal(described.find((e) => e.label === "inherits").machine_pinned, false);
});

test("vision-capable accounts are tried first for image requests", () => {
  const pool = poolWith([
    { label: "textonly", apiKey: "k1", visionCapable: false },
    { label: "vision", apiKey: "k2", visionCapable: true },
  ]);
  assert.deepEqual(pool.attempts().map((e) => e.label), ["textonly", "vision"]);
  assert.deepEqual(pool.attempts({ needsVision: true }).map((e) => e.label), ["vision", "textonly"]);
});

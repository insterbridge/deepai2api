import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ConfigError,
  configPath,
  loadConfig,
  saveConfig,
  validateBaseUrl,
} from "../src/config.mjs";

function tempEnv() {
  const root = mkdtempSync(join(tmpdir(), "deepai2api-config-"));
  return { XDG_CONFIG_HOME: root, HOME: root };
}

test("saveConfig writes owner-only config and loadConfig reads it", () => {
  const env = tempEnv();
  saveConfig({ apiKey: "dk_saved", token: "local-token", port: 9123 }, env);
  const file = configPath(env);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.XDG_CONFIG_HOME, "deepai2api")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    apiKey: "dk_saved",
    token: "local-token",
    port: 9123,
  });
  const config = loadConfig(env);
  assert.equal(config.apiKey, "dk_saved");
  assert.equal(config.token, "local-token");
  assert.equal(config.port, 9123);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.baseUrl, "https://api.deepai.org");
});

test("environment variables override the config file", () => {
  const env = tempEnv();
  saveConfig({ apiKey: "file-key", token: "file-token", port: 9000 }, env);
  const config = loadConfig({
    ...env,
    DEEPAI_API_KEY: "env-key",
    DEEPAI2API_TOKEN: "",
    DEEPAI2API_PORT: "7777",
    DEEPAI2API_HOST: "0.0.0.0",
  });
  assert.equal(config.apiKey, "env-key");
  assert.equal(config.token, "");
  assert.equal(config.port, 7777);
  assert.equal(config.host, "0.0.0.0");
});

test("invalid ports are rejected when loading and saving", () => {
  const env = tempEnv();
  assert.throws(() => loadConfig({ ...env, DEEPAI2API_PORT: "nope" }), ConfigError);
  assert.throws(() => loadConfig({ ...env, DEEPAI2API_PORT: "70000" }), ConfigError);
  assert.throws(() => saveConfig({ port: 0 }, env), ConfigError);
});

test("baseUrl only allows https or loopback http origins", () => {
  assert.equal(validateBaseUrl("https://api.deepai.org"), "https://api.deepai.org");
  assert.equal(validateBaseUrl("https://api.deepai.org/"), "https://api.deepai.org");
  assert.equal(validateBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(validateBaseUrl("http://localhost:9999"), "http://localhost:9999");
  assert.throws(() => validateBaseUrl("http://example.com"), ConfigError);
  assert.throws(() => validateBaseUrl("https://api.deepai.org/deepai_code"), ConfigError);
  assert.throws(() => validateBaseUrl("not a url"), ConfigError);
});

test("malformed config files fail loudly", () => {
  const env = tempEnv();
  saveConfig({ apiKey: "x" }, env);
  writeFileSync(configPath(env), "{ not json");
  assert.throws(() => loadConfig(env), /not valid JSON/);
});

test("saved keys are trimmed and other credentials survive updates", () => {
  const env = tempEnv();
  saveConfig({ apiKey: "  dk_trim_me  ", token: "keep-me" }, env);
  saveConfig({ port: 8080 }, env);
  const config = loadConfig(env);
  assert.equal(config.apiKey, "dk_trim_me");
  assert.equal(config.token, "keep-me");
  assert.equal(config.port, 8080);
});

test("accounts and strategy round-trip with duplicate keys collapsed", () => {
  const env = tempEnv();
  saveConfig(
    {
      accounts: [
        { label: "main", apiKey: " key-one " },
        { label: "duplicate", apiKey: "key-one" },
        { apiKey: "key-two" },
      ],
      accountStrategy: "round-robin",
    },
    env,
  );
  const saved = JSON.parse(readFileSync(configPath(env), "utf8"));
  assert.deepEqual(saved.accounts, [
    { label: "main", apiKey: "key-one" },
    { label: "account-3", apiKey: "key-two" },
  ]);
  assert.equal(saved.accountStrategy, "rotate");

  const config = loadConfig(env);
  assert.equal(config.accounts.length, 2);
  assert.equal(config.accountStrategy, "rotate");
});

test("account environment overrides accept comma-separated keys", () => {
  const env = tempEnv();
  saveConfig({ apiKey: "file-key", accounts: [{ label: "file", apiKey: "file-key" }] }, env);
  const config = loadConfig({
    ...env,
    DEEPAI2API_ACCOUNTS: "env-a, env-b",
    DEEPAI2API_ACCOUNT_STRATEGY: "rotate",
  });
  assert.deepEqual(config.accounts.map((account) => account.apiKey), ["env-a", "env-b"]);
  assert.equal(config.accountStrategy, "rotate");
});

test("invalid account configuration fails loudly", () => {
  const env = tempEnv();
  assert.throws(() => saveConfig({ accounts: "nope" }, env), ConfigError);
  assert.throws(() => saveConfig({ accounts: [{ label: "x", apiKey: "" }] }, env), ConfigError);
  assert.throws(() => saveConfig({ accountStrategy: "shuffle" }, env), ConfigError);
  assert.throws(() => loadConfig({ ...env, DEEPAI2API_ACCOUNTS: "[bad json" }), ConfigError);
});

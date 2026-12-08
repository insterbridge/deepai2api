import assert from "node:assert/strict";
import test from "node:test";

import {
  balanceSpent,
  formatPanel,
  formatRefresh,
  formatStatus,
  parseUsagePayload,
  toUsageReport,
} from "../src/usage.js";
import { normalizeModelList } from "../src/models.js";

const PAYLOAD = {
  account: { is_pro: false, plan: "free", is_authenticated: true },
  allowance: {
    enabled: true,
    balance: "200.00000",
    granted: "200.00000",
    refresh_at: "2026-11-08T20:37:27+00:00",
    lane_version: 4,
  },
};

test("parses the deepai2api usage payload", () => {
  const usage = parseUsagePayload(PAYLOAD);
  assert.equal(usage.signedIn, true);
  assert.equal(usage.plan, "free");
  assert.equal(usage.pro, false);
  assert.equal(usage.balance, 200);
  assert.equal(usage.granted, 200);
  assert.equal(usage.refreshAt, Date.parse("2026-11-08T20:37:27+00:00"));
});

test("anonymous payloads are marked as not signed in", () => {
  const usage = parseUsagePayload({
    account: { plan: "free", is_authenticated: false },
    allowance: null,
  });
  assert.equal(usage.signedIn, false);
  assert.equal(usage.balance, null);
  assert.deepEqual(toUsageReport(usage).limits, []);
});

test("builds a credits UsageReport for OMP", () => {
  const usage = parseUsagePayload(PAYLOAD);
  const report = toUsageReport(usage);
  assert.equal(report.provider, "deepai");
  assert.equal(report.limits.length, 1);
  const limit = report.limits[0];
  assert.equal(limit.amount.unit, "credits");
  assert.equal(limit.amount.remaining, 200);
  assert.equal(limit.amount.limit, 200);
  assert.equal(limit.amount.used, 0);
  assert.equal(limit.status, "ok");
  assert.equal(limit.window.resetsAt, usage.refreshAt);
});

test("carries allowance errors and stale balances through the panel", () => {
  const stale = parseUsagePayload({
    ...PAYLOAD,
    allowance_stale: true,
    allowance_error: "DeepAI Code has restarted its check-in too many times today. Try again tomorrow.",
    theos_blocked_until: Date.parse("2026-11-08T20:38:00Z"),
  });
  stale.stale = true;
  assert.match(formatStatus(stale), /stale/);
  const text = formatPanel({
    usage: stale,
    models: [],
    health: { ok: true, signed_in: true },
    config: { url: "http://127.0.0.1:8787" },
    mode: "credits",
  });
  assert.match(text, /200\.00 \/ 200\.00 \(last known\)/);
  assert.match(text, /Check-in .*check-in too many times/);
  assert.match(text, /Blocked/);

  const missing = parseUsagePayload({
    account: { plan: "free", is_authenticated: true },
    allowance: null,
    allowance_error: "check-in refused",
  });
  assert.match(formatStatus(missing), /Theos unavailable/);
});

test("formats the footer with balance and turn spend", () => {
  const usage = parseUsagePayload({ ...PAYLOAD, allowance: { ...PAYLOAD.allowance, balance: "197.00000" } });
  const status = formatStatus(usage, { turnSpent: 3, sessionSpent: 12 });
  assert.match(status, /197\.00\/200\.00 Theos/);
  assert.match(status, /−3\.00 turn/);
  assert.match(status, /−12\.00 session/);
});

test("formats anonymous and offline footers", () => {
  assert.match(formatStatus(null), /anonymous/);
  assert.match(formatStatus(parseUsagePayload({ account: { is_authenticated: false } })), /anonymous/);
  assert.match(formatStatus(null, { offline: true }), /offline/);
});

test("balanceSpent ignores refreshes and missing values", () => {
  assert.equal(balanceSpent(200, 197), 3);
  assert.equal(balanceSpent(197, 200), 0);
  assert.equal(balanceSpent(null, 197), 0);
  assert.equal(balanceSpent(200, null), 0);
});

test("refresh formatting keeps minutes and drops seconds", () => {
  const text = formatRefresh(Date.parse("2026-11-08T20:37:27Z"), Date.parse("2026-11-08T13:25:00Z"));
  assert.match(text, /^2026-11-08 20:37 UTC/);
  assert.match(text, /7h 12m/);
});

test("panel includes credits, frontier rates, and unmetered models", () => {
  const usage = parseUsagePayload(PAYLOAD);
  const models = normalizeModelList([
    {
      id: "glm-5.3-flash",
      name: "GLM 5.3 Flash",
      context_window: 1048576,
      max_tokens: 131072,
      reasoning: true,
      input_modalities: ["text"],
      tier: "unmetered",
      premier: false,
      theos_per_request: "0",
    },
    {
      id: "glm-5.3",
      name: "GLM 5.3",
      context_window: 1048576,
      max_tokens: 131072,
      reasoning: true,
      input_modalities: ["text"],
      tier: "frontier",
      premier: true,
      theos_per_request: "3",
    },
  ]);
  const text = formatPanel({
    usage,
    models,
    health: { ok: true, signed_in: true },
    config: { url: "http://127.0.0.1:8787" },
    mode: "status",
  });
  assert.match(text, /DeepAI Code/);
  assert.match(text, /200\.00 \/ 200\.00/);
  assert.match(text, /FRONTIER/);
  assert.match(text, /~3 Theos\/req/);
  assert.match(text, /UNMETERED/);
});

test("pool metadata is surfaced in status and panel", () => {
  const payload = {
    ...PAYLOAD,
    strategy: "failover",
    active_account: "primary",
    accounts: [
      {
        label: "backup",
        available: false,
        cooldown_until: 1794279628698,
        anonymous: false,
        balance: "50.5",
        granted: "100",
        refresh_at: "2026-11-09T20:37:27Z",
      },
      {
        label: "primary",
        available: true,
        cooldown_until: null,
        anonymous: false,
        balance: "-8.70516",
        granted: "200",
        refresh_at: "2026-11-10T20:37:27Z",
        allowance_stale: true,
      },
      {
        label: "thirdaccount",
        available: true,
        allowance_error: "check-in unavailable",
      },
    ],
  };
  const usage = parseUsagePayload(payload);
  assert.equal(usage.strategy, "failover");
  assert.equal(usage.activeAccount, "primary");
  assert.equal(usage.accountCount, 3);

  assert.equal(usage.poolAccounts[0].balance, 50.5);
  assert.equal(usage.poolAccounts[1].balance, -8.70516);

  const status = formatStatus(usage);
  assert.match(status, /primary -?8\.71\/200 OVR · 3 accounts · failover/);
  assert.ok(status.length < 80, `footer length ${status.length}: ${status}`);
  const panel = formatPanel({
    usage,
    models: [],
    health: { ok: true, signed_in: true },
    config: { url: "http://127.0.0.1:8787" },
  });
  assert.match(panel, /Accounts 3/);
  assert.match(panel, /^    Status   unavailable/m);
  assert.match(panel, /Check-in check-in unavailable/);
  assert.match(panel, /Refresh/);
});

test("a single account keeps the footer compact", () => {
  const usage = parseUsagePayload({ ...PAYLOAD, accounts: [{ label: "only", available: true }], active_account: "only" });
  assert.doesNotMatch(formatStatus(usage), /only/);
});

test("OMP usage report carries each account's balance and reports missing balances", () => {
  const usage = parseUsagePayload({
    ...PAYLOAD,
    strategy: "failover",
    active_account: "primary",
    accounts: [
      { label: "primary", balance: "40", granted: "100", refresh_at: "2026-11-12T20:00:00Z", available: true },
      { label: "backup", balance: "-8.70516", granted: "200", refresh_at: "2026-11-12T20:00:00Z", available: true },
      { label: "blocked", balance: null, granted: null, allowance_error: "check_in_refused", available: false },
    ],
  });
  const report = toUsageReport(usage);
  assert.equal(report.limits.length, 2);
  assert.equal(report.limits[0].label, "Daily Theos · primary (active)");
  assert.equal(report.limits[0].amount.remaining, 40);
  assert.equal(report.limits[1].amount.remaining, -8.70516);
  assert.equal(report.limits[1].status, "exhausted");
  assert.ok(report.notes.some((note) => /blocked: check_in_refused/.test(note)));
});

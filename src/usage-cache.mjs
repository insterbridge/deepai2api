import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const FIELDS = new Set([
  "accountKey",
  "account",
  "accountAt",
  "allowance",
  "allowanceAt",
  "allowanceError",
  "allowanceErrorBody",
  "allowanceErrorAt",
  "lastTheosAt",
  "theosBlockedUntil",
  "accountSnapshots",
  "lane",
  "visionVerified",
  "visionDenied",
  "textOnlyModels",
]);

/**
 * Last-known account/allowance snapshots survive server restarts. DeepAI's
 * /theos endpoint is a check-in endpoint with a daily restart budget, so it
 * must never be treated as a cheap billing poll.
 */
export class UsageCache {
  constructor(path) {
    this.path = path;
    this.state = this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const state = {};
      for (const key of FIELDS) {
        if (key in parsed) state[key] = parsed[key];
      }
      if (state.allowance && typeof state.allowance === "object") {
        delete state.allowance.check_in;
      }
      if (state.accountSnapshots !== undefined && (!state.accountSnapshots || typeof state.accountSnapshots !== "object" || Array.isArray(state.accountSnapshots))) {
        delete state.accountSnapshots;
      }
      if (state.textOnlyModels !== undefined && !Array.isArray(state.textOnlyModels)) {
        delete state.textOnlyModels;
      }
      if (state.lane !== undefined && !Number.isInteger(state.lane)) delete state.lane;
      for (const key of ["visionVerified", "visionDenied"]) {
        if (state[key] !== undefined && !Array.isArray(state[key])) delete state[key];
      }
      return state;
    } catch {
      return {};
    }
  }

  get() {
    return this.state;
  }

  patch(patch) {
    this.state = { ...this.state, ...patch };
    this.save();
  }

  save() {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
    } catch {
      // Cache persistence is an optimization; never fail a usage request.
    }
  }
}

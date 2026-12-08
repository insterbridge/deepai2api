import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import deepaiExtension from "../src/index.js";

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  response.end(text);
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function startFakeServer() {
  const state = {
    balance: "200.00000",
    calls: [],
  };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    state.calls.push(path);
    if (path === "/health") {
      json(response, 200, { status: "ok", name: "deepai2api", signed_in: true });
      return;
    }
    if (path === "/v1/models") {
      json(response, 200, {
        object: "list",
        default_model: "glm-5.3",
        data: [
          {
            id: "glm-5.3",
            object: "model",
            owned_by: "deepai",
            name: "GLM 5.3",
            context_window: 1048576,
            max_tokens: 131072,
            reasoning: true,
            input_modalities: ["text"],
            tier: "frontier",
            premier: true,
            theos_per_request: "3",
          },
          {
            id: "glm-5.3-flash",
            object: "model",
            owned_by: "deepai",
            name: "GLM 5.3 Flash",
            context_window: 1048576,
            max_tokens: 131072,
            reasoning: true,
            input_modalities: ["text", "image"],
            tier: "unmetered",
            premier: false,
            theos_per_request: "0",
          },
        ],
      });
      return;
    }
    if (path === "/v1/usage") {
      json(response, 200, {
        account: { plan: "free", is_authenticated: true, is_pro: false },
        allowance: {
          enabled: true,
          balance: state.balance,
          granted: "200.00000",
          refresh_at: "2026-11-08T20:37:27+00:00",
        },
      });
      return;
    }
    json(response, 404, { error: { message: `unknown ${path}` } });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

function createPi() {
  const providers = [];
  const commands = [];
  const events = new Map();
  return {
    providers,
    commands,
    logger: { info() {}, warn() {}, error() {} },
    registerProvider(name, config) {
      providers.push({ name, config });
    },
    registerCommand(name, definition) {
      commands.push({ name, definition });
    },
    on(name, handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    async emit(name, event, ctx) {
      for (const handler of events.get(name) ?? []) await handler(event, ctx);
    },
  };
}

function createUi() {
  const statuses = [];
  const notifications = [];
  let component = null;
  let options = null;
  let pending = Promise.resolve();
  return {
    statuses,
    notifications,
    get component() {
      return component;
    },
    get options() {
      return options;
    },
    get ready() {
      return pending;
    },
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      custom(factory, opts) {
        options = opts;
        pending = Promise.resolve(
          factory({ size: () => ({ rows: 40, columns: 100 }), requestRender() {} }, {}, {}, () => {}),
        ).then((created) => {
          component = created;
        });
        return pending;
      },
      notify(message, type) {
        notifications.push({ message, type });
      },
    },
  };
}

function extractNodeText(node) {
  if (!node || typeof node !== "object") return "";
  const parts = [];
  if (typeof node.props?.text === "string") parts.push(node.props.text);
  if (Array.isArray(node.props?.spans)) {
    for (const span of node.props.spans) {
      if (typeof span?.t === "string") parts.push(span.t);
    }
  }
  const children = typeof node.children === "function" ? node.children() : node.props?.children ?? node.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const text = extractNodeText(child);
      if (text) parts.push(text);
    }
  } else if (children && typeof children === "object") {
    const text = extractNodeText(children);
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

function panelText(component) {
  if (typeof component?.render === "function") return component.render(100).join("\n");
  return extractNodeText(component);
}

test("extension registers the provider, usage report, command, and Tern panel", async (t) => {
  const fake = await startFakeServer();
  t.after(() => fake.close());
  const stateDir = mkdtempSync(join(tmpdir(), "deepai-plugin-state-"));
  const configDir = mkdtempSync(join(tmpdir(), "deepai-plugin-config-"));
  const previous = {
    url: process.env.DEEPAI2API_URL,
    state: process.env.DEEPAI2API_STATE_DIR,
    autostart: process.env.DEEPAI2API_AUTOSTART,
    xdg: process.env.XDG_CONFIG_HOME,
    token: process.env.DEEPAI2API_TOKEN,
  };
  process.env.DEEPAI2API_URL = fake.url;
  process.env.DEEPAI2API_STATE_DIR = stateDir;
  process.env.DEEPAI2API_AUTOSTART = "0";
  process.env.XDG_CONFIG_HOME = configDir;
  delete process.env.DEEPAI2API_TOKEN;
  t.after(() => {
    for (const [key, value] of [
      ["DEEPAI2API_URL", previous.url],
      ["DEEPAI2API_STATE_DIR", previous.state],
      ["DEEPAI2API_AUTOSTART", previous.autostart],
      ["XDG_CONFIG_HOME", previous.xdg],
      ["DEEPAI2API_TOKEN", previous.token],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const pi = createPi();
  await deepaiExtension(pi);

  assert.equal(pi.providers.length, 1);
  assert.equal(pi.providers[0].name, "deepai");
  assert.equal(pi.providers[0].config.baseUrl, `${fake.url}/v1`);
  assert.equal(pi.providers[0].config.api, "openai-completions");
  assert.match(pi.providers[0].config.headers["X-Session-Affinity"], /^[0-9a-f-]{36}$/);
  assert.equal(pi.providers[0].config.models.length, 18);
  assert.equal(typeof pi.providers[0].config.usage.fetchUsage, "function");

  const view = createUi();
  const ctx = {
    hasUI: true,
    ui: view.ui,
    model: { id: "glm-5.3", provider: "deepai" },
  };
  await pi.emit("session_start", {}, ctx);
  assert.ok(fake.state.calls.filter((path) => path === "/health").length >= 1);

  assert.equal(pi.providers.length, 2);
  const live = pi.providers.at(-1).config;
  assert.deepEqual(live.models.map((model) => model.id), ["glm-5.3", "glm-5.3-flash"]);
  assert.match(view.statuses.at(-1).text, /200\.00\/200\.00 Theos/);

  const report = await live.usage.fetchUsage();
  assert.equal(report.provider, "deepai");
  assert.equal(report.limits[0].amount.unit, "credits");
  assert.equal(report.limits[0].amount.remaining, 200);

  const command = pi.commands.find((entry) => entry.name === "deepai-code");
  assert.ok(command);
  const panelView = createUi();
  await command.definition.handler("status", { ...ctx, ui: panelView.ui });
  await panelView.ready;
  const text = panelText(panelView.component);
  assert.match(text, /DeepAI Code/);
  assert.match(text, /FRONTIER/);
  assert.match(text, /~3 Theos\/req/);
  assert.match(text, /UNMETERED/);
  assert.equal(panelView.options.overlay, true);
  assert.equal("overlayOptions" in panelView.options, false);
  const footerView = createUi();
  await command.definition.handler("footer off", { ...ctx, ui: footerView.ui });
  assert.equal(footerView.statuses.at(-1).text, "");
  assert.equal(JSON.parse(readFileSync(join(stateDir, "deepai-footer.json"), "utf8")).enabled, false);
  assert.match(footerView.notifications.at(-1).message, /off/);
  await command.definition.handler("footer on", { ...ctx, ui: footerView.ui });
  assert.match(footerView.statuses.at(-1).text, /200\.00/);
  assert.equal(JSON.parse(readFileSync(join(stateDir, "deepai-footer.json"), "utf8")).enabled, true);
  await command.definition.handler("footer status", { ...ctx, ui: footerView.ui });
  assert.match(footerView.notifications.at(-1).message, /on/);

  fake.state.balance = "197.00000";
  const turnView = createUi();
  const turnCtx = { ...ctx, ui: turnView.ui };
  await pi.emit("turn_start", {}, turnCtx);
  await pi.emit("turn_end", {}, turnCtx);
  const finalStatus = turnView.statuses.at(-1).text;
  assert.match(finalStatus, /197\.00\/200\.00 Theos/);
  assert.match(finalStatus, /−3\.00 turn/);
  await pi.emit("session_stop");
});

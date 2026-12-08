import assert from "node:assert/strict";
import test from "node:test";

import {
  bodyRows,
  createOutputPanel,
  createOutputPanelNode,
  createOutputPanelRows,
} from "../src/panel.js";

function createMockPiTui({ native = true, supportsButton = true } = {}) {
  return {
    jsx(kind, props, key) {
      return { kind, props, key };
    },
    signal(initial) {
      let value = initial;
      const getter = () => value;
      getter.set = (next) => {
        value = next;
      };
      return getter;
    },
    untrack(fn) {
      return fn();
    },
    nativeRendering() {
      return native;
    },
    nativeSupports(kind) {
      return kind === "button" ? supportsButton : false;
    },
  };
}

test("bodyRows computes visible body height with fallbacks", () => {
  assert.equal(bodyRows(20), 13);
  assert.equal(bodyRows(0), 1);
  assert.equal(bodyRows(Number.NaN), 17);
  assert.equal(bodyRows(-5), 17);
});

test("createOutputPanelNode renders Tern native overlay with button close", () => {
  const piTui = createMockPiTui({ native: true, supportsButton: true });
  const node = createOutputPanelNode(
    "hello world",
    { size: () => ({ rows: 30, columns: 80 }) },
    () => {},
    piTui,
  );

  assert.equal(node.kind, "overlay");
  assert.equal(node.key, "report");
  assert.equal(node.props.role, "omp.overlay.report");
  assert.equal(node.props.anchor, "center");
  assert.equal(node.props.size, "lg");
  assert.equal(node.props.modal, true);
  assert.equal(node.props.head, "DeepAI Code");

  const col = node.props.children;
  assert.equal(col.kind, "col");
  assert.equal(col.props.role(), undefined);
  assert.deepEqual(col.props.term(), {
    title: "DeepAI Code",
    closeKey: "Esc",
    offset: 0,
    maxRows: 28,
  });

  const [body, actions] = col.props.children;
  assert.equal(body.kind, "col");
  assert.equal(body.props.role, "omp.report.body");
  assert.deepEqual(body.props.children.props.spans, [{ t: "hello world", s: "mono" }]);
  assert.equal(body.props.children.props.wrap, "word");

  assert.equal(actions.kind, "row");
  assert.equal(actions.props.role, "omp.actions");
  const [spacer, closeBtn] = actions.props.children;
  assert.equal(spacer.kind, "spacer");
  assert.equal(spacer.props.grow, 1);
  assert.equal(closeBtn.kind, "button");
  assert.equal(closeBtn.key, "close");
  assert.equal(closeBtn.props.role, "omp.btn");
  assert.equal(closeBtn.props.text, "Close");
  assert.deepEqual(closeBtn.props.actions, { click: "close" });
  assert.deepEqual(closeBtn.props.keys, ["escape"]);
});

test("createOutputPanelNode falls back to row close button when button is unsupported", () => {
  const piTui = createMockPiTui({ native: true, supportsButton: false });
  const node = createOutputPanelNode("hello", { size: () => ({ rows: 30, columns: 80 }) }, () => {}, piTui);
  const [, actions] = node.props.children.props.children;
  const [, closeBtn] = actions.props.children;

  assert.equal(closeBtn.kind, "row");
  assert.equal(closeBtn.key, "close");
  assert.equal(closeBtn.props.role, "omp.btn");
  assert.deepEqual(closeBtn.props.actions, { click: "close" });
  assert.equal(closeBtn.props.children[0].kind, "text");
  assert.equal(closeBtn.props.children[0].props.text, "Close");
  assert.equal(closeBtn.props.children[1].kind, "kbd");
  assert.deepEqual(closeBtn.props.children[1].props.keys, ["escape"]);
});

test("createOutputPanelNode handles onAction and onKey dismiss, scroll, and release filtering", () => {
  const piTui = createMockPiTui({ native: true, supportsButton: true });
  let closed = 0;
  const node = createOutputPanelNode(
    "line1\nline2",
    { size: () => ({ rows: 30, columns: 80 }) },
    () => {
      closed += 1;
    },
    piTui,
  );
  const col = node.props.children;
  const [body] = col.props.children;

  assert.equal(node.props.onKey({ id: "escape", kind: "release" }), false);
  assert.equal(node.props.onKey({ id: "down", kind: "release" }), false);
  assert.equal(closed, 0);
  assert.equal(col.props.term().offset, 0);

  assert.equal(node.props.onKey({ id: "down" }), true);
  assert.equal(col.props.term().offset, 1);
  assert.deepEqual(body.props.scroll(), { by: "line-down", n: 1 });

  assert.equal(node.props.onKey({ id: "j" }), true);
  assert.equal(col.props.term().offset, 2);
  assert.deepEqual(body.props.scroll(), { by: "line-down", n: 2 });

  assert.equal(node.props.onKey({ id: "up" }), true);
  assert.equal(col.props.term().offset, 1);
  assert.deepEqual(body.props.scroll(), { by: "line-up", n: 3 });

  assert.equal(node.props.onKey({ id: "k" }), true);
  assert.equal(col.props.term().offset, 0);

  assert.equal(node.props.onKey({ id: "pageDown" }), true);
  assert.equal(col.props.term().offset, 22);
  assert.deepEqual(body.props.scroll(), { by: "page-down", n: 5 });

  assert.equal(node.props.onKey({ id: "space" }), true);
  assert.equal(col.props.term().offset, 44);

  assert.equal(node.props.onKey({ id: "pageUp" }), true);
  assert.equal(col.props.term().offset, 22);

  assert.equal(node.props.onKey({ id: "home" }), true);
  assert.equal(col.props.term().offset, 0);

  assert.equal(node.props.onKey({ id: "end" }), true);
  assert.equal(col.props.term().offset, Number.MAX_SAFE_INTEGER);

  assert.equal(node.props.onKey({ id: "g" }), true);
  assert.equal(col.props.term().offset, 0);

  assert.equal(node.props.onKey({ id: "shift+g" }), true);
  assert.equal(col.props.term().offset, Number.MAX_SAFE_INTEGER);

  assert.equal(node.props.onKey({ id: "x" }), false);

  node.props.onAction("close");
  node.props.onAction("cancel");
  assert.equal(node.props.onKey({ id: "escape" }), true);
  assert.equal(closed, 1);
});

test("createOutputPanelNode dismisses on q, enter, ctrl+c, and keybinding matches", () => {
  const piTui = createMockPiTui({ native: true });
  for (const key of [{ id: "q" }, { id: "enter" }, { id: "ctrl+c" }]) {
    let closed = 0;
    const node = createOutputPanelNode("hello", {}, () => (closed += 1), piTui);
    assert.equal(node.props.onKey(key), true);
    assert.equal(closed, 1);
  }

  for (const action of ["app.interrupt", "tui.select.cancel"]) {
    let closed = 0;
    const keybindings = {
      matches(key, name) {
        return key?.id === "custom" && name === action;
      },
    };
    const node = createOutputPanelNode("hello", {}, () => (closed += 1), piTui, keybindings);
    assert.equal(node.props.onKey({ id: "custom" }), true);
    assert.equal(closed, 1);
  }
});

test("createOutputPanelNode renders plain terminal col with omp.report role", () => {
  const piTui = createMockPiTui({ native: false, supportsButton: false });
  const node = createOutputPanelNode(
    "terminal output",
    { size: () => ({ rows: 40, columns: 100 }) },
    () => {},
    piTui,
  );

  assert.equal(node.kind, "col");
  assert.equal(node.props.role(), "omp.report");
  assert.deepEqual(node.props.term(), {
    title: "DeepAI Code",
    closeKey: "Esc",
    offset: 0,
    maxRows: 38,
  });
});

test("createOutputPanelRows wraps, scrolls, and dismisses cleanly with ui.size()", () => {
  let closed = 0;
  let renders = 0;
  const text = Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n");
  const panel = createOutputPanelRows(
    text,
    {
      size: () => ({ rows: 20, columns: 60 }),
      requestRender() {
        renders += 1;
      },
    },
    () => {
      closed += 1;
    },
  );

  assert.equal("describe" in panel, false);
  assert.equal("handleNativeEvent" in panel, false);
  assert.equal("focused" in panel, false);

  const before = panel.render(60);
  assert.equal(before.length, bodyRows(20) + 3);
  assert.match(before[0], /DeepAI Code/);
  assert.match(before.at(-1), /esc close/);

  panel.handleInput("j");
  assert.equal(renders, 1);
  const after = panel.render(60);
  assert.notDeepEqual(before, after);

  panel.handleInput("\u001b");
  panel.handleInput("q");
  assert.equal(closed, 1);
});

test("createOutputPanelRows fits width from ui.size()", () => {
  const panel = createOutputPanelRows(
    "x".repeat(300),
    { size: () => ({ rows: 30, columns: 40 }) },
    () => {},
  );
  for (const line of panel.render(80)) assert.ok(line.length <= 40);
});

test("createOutputPanel falls back to rows outside OMP runtime", async () => {
  const panel = await createOutputPanel(
    "hello",
    { size: () => ({ rows: 30, columns: 80 }) },
    () => {},
  );
  assert.equal(typeof panel.render, "function");
  assert.match(panel.render(80).join("\n"), /hello/);
});

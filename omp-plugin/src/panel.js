// OMP 19.2+ reactive UiNode overlay panel with legacy rows fallback.

const TITLE = "DeepAI Code";

let piTuiPromise = null;

function positiveFinite(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function hostRows(ui) {
  return positiveFinite(ui?.size?.()?.rows) ?? positiveFinite(ui?.terminal?.rows) ?? 24;
}

function hostCols(ui, fallback) {
  return positiveFinite(ui?.size?.()?.columns) ?? positiveFinite(ui?.terminal?.columns) ?? fallback;
}

export function bodyRows(termRows) {
  const rows = Number.isFinite(termRows) && termRows > 0 ? termRows : termRows === 0 ? 0 : 24;
  return Math.max(1, rows - 4 - 3);
}

export function loadPiTui() {
  if (!piTuiPromise) {
    piTuiPromise = (async () => {
      try {
        const mod = await import("@oh-my-pi/pi-tui");
        if (
          typeof mod?.jsx === "function" &&
          typeof mod?.signal === "function" &&
          typeof mod?.untrack === "function" &&
          typeof mod?.nativeRendering === "function"
        ) {
          return mod;
        }
      } catch {
        // Unavailable outside OMP 19.2+ host runtime.
      }
      return null;
    })();
  }
  return piTuiPromise;
}

export function createOutputPanelNode(text, ui, done, piTui, keybindings) {
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    done(undefined);
  };

  const offset = piTui.signal(0);
  const scrollCmd = piTui.signal(undefined);
  const maxRows = () => Math.max(8, hostRows(ui) - 2);

  const step = (by) => {
    const page = Math.max(1, maxRows() - 6);
    const cur = piTui.untrack(offset);
    let next = cur;
    if (by === "line-down") next = cur + 1;
    else if (by === "line-up") next = cur - 1;
    else if (by === "page-down") next = cur + page;
    else if (by === "page-up") next = cur - page;
    else if (by === "start") next = 0;
    else if (by === "end") next = Number.MAX_SAFE_INTEGER;
    offset.set(Math.max(0, next));
    scrollCmd.set({ by, n: (piTui.untrack(scrollCmd)?.n ?? 0) + 1 });
  };

  const onKey = (key) => {
    if (key?.kind === "release") return false;
    const id = key?.id;
    if (id === "down" || id === "j") {
      step("line-down");
      return true;
    }
    if (id === "up" || id === "k") {
      step("line-up");
      return true;
    }
    if (id === "pageDown" || id === "space") {
      step("page-down");
      return true;
    }
    if (id === "pageUp") {
      step("page-up");
      return true;
    }
    if (id === "home" || id === "g") {
      step("start");
      return true;
    }
    if (id === "end" || id === "shift+g") {
      step("end");
      return true;
    }
    if (
      id === "escape" ||
      id === "q" ||
      id === "enter" ||
      id === "ctrl+c" ||
      keybindings?.matches?.(key, "app.interrupt") ||
      keybindings?.matches?.(key, "tui.select.cancel")
    ) {
      close();
      return true;
    }
    return false;
  };

  const onAction = (act) => {
    if (act === "close" || act === "cancel") close();
  };

  const closeButton =
    typeof piTui.nativeSupports === "function" && piTui.nativeSupports("button")
      ? piTui.jsx(
          "button",
          {
            role: "omp.btn",
            text: "Close",
            actions: { click: "close" },
            keys: ["escape"],
            title: "Close  esc",
          },
          "close",
        )
      : piTui.jsx(
          "row",
          {
            role: "omp.btn",
            align: "center",
            gap: "xs",
            actions: { click: "close" },
            title: "Close  esc",
            children: [
              piTui.jsx("text", { text: "Close" }),
              piTui.jsx("kbd", { keys: ["escape"] }),
            ],
          },
          "close",
        );

  const panelCol = piTui.jsx("col", {
    role: () => (piTui.nativeRendering() ? undefined : "omp.report"),
    gap: "md",
    term: () => ({
      title: TITLE,
      closeKey: "Esc",
      offset: offset(),
      maxRows: maxRows(),
    }),
    onKey,
    onAction,
    children: [
      piTui.jsx(
        "col",
        {
          role: "omp.report.body",
          scroll: scrollCmd,
          children: piTui.jsx(
            "text",
            {
              spans: [{ t: String(text), s: "mono" }],
              wrap: "word",
            },
            "content",
          ),
        },
        "body",
      ),
      piTui.jsx(
        "row",
        {
          role: "omp.actions",
          align: "center",
          gap: "sm",
          children: [piTui.jsx("spacer", { grow: 1 }), closeButton],
        },
        "actions",
      ),
    ],
  });

  if (piTui.nativeRendering()) {
    return piTui.jsx(
      "overlay",
      {
        role: "omp.overlay.report",
        anchor: "center",
        size: "lg",
        modal: true,
        head: TITLE,
        onKey,
        onAction,
        children: panelCol,
      },
      "report",
    );
  }

  return panelCol;
}

export function createOutputPanelRows(text, ui, done) {
  const lines = String(text).split("\n");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    done(undefined);
  };
  let scroll = 0;
  let cached = null;
  let cacheKey = "";

  return {
    render(width) {
      const termRows = hostRows(ui);
      const termCols = hostCols(ui, width);
      const w = Math.max(8, Math.min(width, termCols));
      const inner = w - 4;
      const maxBody = bodyRows(termRows);
      const key = `${w}|${termRows}|${scroll}`;
      if (cached && cacheKey === key) return cached;

      const wrap = (line) => {
        if (line.length <= inner) return [line];
        const out = [];
        for (let i = 0; i < line.length; i += inner) out.push(line.slice(i, i + inner));
        return out;
      };
      const all = lines.flatMap(wrap);
      const maxScroll = Math.max(0, all.length - maxBody);
      if (scroll > maxScroll) scroll = maxScroll;
      const view = all.slice(scroll, scroll + maxBody);
      const top = `╭─ ${TITLE} ${"─".repeat(Math.max(0, w - TITLE.length - 5))}╮`;
      const bottom = `╰${"─".repeat(Math.max(0, w - 2))}╯`;
      const more = all.length > maxBody;
      const hint = more
        ? `↑↓ scroll · ${scroll + 1}-${scroll + view.length}/${all.length} · esc close`
        : "esc close";
      const body = view.map((line) => `│ ${line.padEnd(inner)} │`);
      cached = [top, ...body, bottom, `│ ${hint.slice(0, inner).padEnd(inner)} │`];
      cacheKey = key;
      return cached;
    },
    handleInput(data) {
      if (data === "\u001b" || data === "q" || data === "\r" || data === "\n") {
        close();
        return;
      }
      const maxBody = bodyRows(hostRows(ui));
      if (data === "\u001b[B" || data === "j") scroll += 1;
      else if (data === "\u001b[A" || data === "k") scroll = Math.max(0, scroll - 1);
      else if (data === "\u001b[6~") scroll += maxBody;
      else if (data === "\u001b[5~") scroll = Math.max(0, scroll - maxBody);
      else return;
      cached = null;
      try {
        ui?.requestRender?.();
      } catch {
        // Render requests are best-effort.
      }
    },
    invalidate() {
      cached = null;
      cacheKey = "";
    },
  };
}

export async function createOutputPanel(text, ui, done, keybindings) {
  const piTui = await loadPiTui();
  if (piTui) return createOutputPanelNode(text, ui, done, piTui, keybindings);
  return createOutputPanelRows(text, ui, done);
}

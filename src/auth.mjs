import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

import { PRODUCTION_BASE_URL } from "./config.mjs";

const EXCHANGE_TIMEOUT_MS = 20_000;

export class SignInError extends Error {
  constructor(message) {
    super(message);
    this.name = "SignInError";
  }
}

function secretsEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildSignInUrl({ baseUrl = PRODUCTION_BASE_URL, state, port }) {
  const url = new URL("/deepai_code/desktop_auth/", baseUrl);
  url.search = new URLSearchParams({ state, port: String(port) }).toString();
  return url.href;
}

export async function exchangeCode(code, { baseUrl = PRODUCTION_BASE_URL, request = fetch, signal } = {}) {
  let response;
  try {
    response = await request(`${baseUrl.replace(/\/+$/, "")}/deepai_code/desktop_auth/exchange/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new SignInError("Could not reach DeepAI to finish signing in. Check your connection, then try again.");
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) {
      throw new SignInError("This sign-in link expired or was already used. Start sign-in again.");
    }
    if (response.status === 429) {
      throw new SignInError("Too many sign-in attempts. Wait a moment, then try again.");
    }
    throw new SignInError("DeepAI could not finish signing in right now. Try again shortly.");
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SignInError("DeepAI returned an invalid sign-in response. Start sign-in again.");
  }
  if (!payload || typeof payload.api_key !== "string" || !payload.api_key || /[\r\n]/.test(payload.api_key)) {
    throw new SignInError("DeepAI returned an invalid sign-in response. Start sign-in again.");
  }
  return {
    apiKey: payload.api_key,
    username: typeof payload.username === "string" ? payload.username : "",
    isPro: payload.is_pro === true,
  };
}

export async function openInBrowser(url) {
  const platform = process.platform;
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    let child;
    try {
      child = spawn(command, args, { stdio: "ignore", detached: true });
    } catch {
      finish();
      return;
    }
    child.once("error", finish);
    child.once("spawn", () => {
      child.unref();
      finish();
    });
    setTimeout(finish, 1_000).unref();
  }).catch(() => {});
}

function htmlPage(title, message) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>
body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.5rem;line-height:1.5}
h1{font-size:1.25rem}code{background:#eee;padding:.1rem .3rem;border-radius:.2rem}
</style></head><body><h1>${title}</h1><p>${message}</p></body></html>`;
}

function sendHtml(response, status, title, message) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  response.end(htmlPage(title, message));
}

/**
 * Runs the same RFC 8252 loopback flow as the desktop app:
 * the browser signs in at DeepAI and redirects to 127.0.0.1 with a one-time code.
 */
export async function runSignIn({
  baseUrl = PRODUCTION_BASE_URL,
  request = fetch,
  save,
  openBrowser = openInBrowser,
  log = console.log,
  timeoutMs = 300_000,
} = {}) {
  if (typeof save !== "function") throw new TypeError("runSignIn requires a save(credentials) callback.");
  const state = randomBytes(32).toString("hex");
  let settled = false;
  let exchanging = null;
  let timer = null;
  let server = null;
  let resolveOutcome;
  let rejectOutcome;
  const outcome = new Promise((resolve, reject) => {
    resolveOutcome = resolve;
    rejectOutcome = reject;
  });
  outcome.catch(() => {});

  const finish = (error, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server?.close();
    if (error) rejectOutcome(error);
    else resolveOutcome(value);
  };

  server = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendHtml(res, 400, "Invalid request", "The sign-in callback was malformed.");
      return;
    }
    if (url.pathname !== "/auth-callback") {
      sendHtml(res, 404, "Not found", "This server only handles DeepAI sign-in callbacks.");
      return;
    }
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state") ?? "";
    if (req.method !== "GET" || !code || code.length > 4096 || !secretsEqual(returnedState, state)) {
      sendHtml(res, 400, "Invalid sign-in callback", "Start sign-in again in the app or CLI.");
      return;
    }
    if (exchanging !== null) {
      if (code !== exchanging) {
        sendHtml(res, 409, "Sign-in already in progress", "Finish the other sign-in tab first.");
        return;
      }
      outcome.then(
        () => sendHtml(res, 200, "Signed in", "You can close this tab."),
        () => sendHtml(res, 400, "Sign-in failed", "Return to the terminal and try again."),
      );
      return;
    }
    exchanging = code;
    (async () => {
      try {
        const credentials = await exchangeCode(code, { baseUrl, request });
        if (settled) {
          sendHtml(res, 400, "Sign-in timed out", "Return to the terminal and try again.");
          return;
        }
        await save(credentials);
        if (settled) {
          sendHtml(res, 400, "Sign-in timed out", "Return to the terminal and try again.");
          return;
        }
        sendHtml(res, 200, "Signed in to DeepAI", "You can close this tab and return to the terminal.");
        finish(null, credentials);
      } catch (error) {
        sendHtml(res, 400, "Sign-in failed", "Return to the terminal and try again.");
        finish(error instanceof SignInError ? error : new SignInError("Sign-in failed. Try again."));
      }
    })();
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    throw new SignInError(`Could not start the local sign-in callback: ${error.message}`);
  }

  const address = server.address();
  const url = buildSignInUrl({ baseUrl, state, port: address.port });
  log(
    `Open this URL to sign in to DeepAI, or create an account there:\n\n  ${url}\n\n` +
      "The CLI waits for the browser callback. Press Ctrl+C to cancel.",
  );
  await openBrowser(url).catch(() => {});

  if (!settled) {
    timer = setTimeout(() => {
      finish(new SignInError("Sign-in timed out. Start sign-in again."));
    }, timeoutMs);
    timer.unref?.();
  }

  return outcome;
}

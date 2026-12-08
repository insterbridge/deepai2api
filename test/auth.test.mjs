import assert from "node:assert/strict";
import test from "node:test";

import { buildSignInUrl, exchangeCode, runSignIn, SignInError } from "../src/auth.mjs";
import { jsonResponse, readJsonBody, startTestServer } from "./helpers.mjs";

test("buildSignInUrl matches the desktop app's callback contract", () => {
  const url = new URL(
    buildSignInUrl({ state: "a".repeat(64), port: 43210 }),
  );
  assert.equal(url.origin, "https://api.deepai.org");
  assert.equal(url.pathname, "/deepai_code/desktop_auth/");
  assert.equal(url.searchParams.get("state"), "a".repeat(64));
  assert.equal(url.searchParams.get("port"), "43210");
});

test("exchangeCode posts the one-time code and validates the response", async (t) => {
  const seen = [];
  const upstream = await startTestServer(async (request, response) => {
    seen.push({ path: request.url, body: await readJsonBody(request) });
    jsonResponse(response, 200, { api_key: "dk_test_key", username: "alice", is_pro: true });
  });
  t.after(() => upstream.close());

  const credentials = await exchangeCode("one-time-code", { baseUrl: upstream.url });
  assert.deepEqual(credentials, { apiKey: "dk_test_key", username: "alice", isPro: true });
  assert.equal(seen[0].path, "/deepai_code/desktop_auth/exchange/");
  assert.deepEqual(seen[0].body, { code: "one-time-code" });
});

test("exchangeCode reports expired links distinctly", async (t) => {
  const upstream = await startTestServer(async (request, response) => {
    await readJsonBody(request);
    jsonResponse(response, 401, { error: { message: "expired" } });
  });
  t.after(() => upstream.close());
  await assert.rejects(exchangeCode("stale", { baseUrl: upstream.url }), /expired or was already used/);
});

test("runSignIn completes the loopback flow and saves credentials", async (t) => {
  const exchanges = [];
  const upstream = await startTestServer(async (request, response) => {
    exchanges.push(await readJsonBody(request));
    jsonResponse(response, 200, { api_key: "dk_from_browser", username: "bob", is_pro: false });
  });
  t.after(() => upstream.close());

  let saved = null;
  let callbackStatus = null;
  const credentials = await runSignIn({
    baseUrl: upstream.url,
    log: () => {},
    save: async (value) => {
      saved = value;
    },
    openBrowser: async (signInUrl) => {
      const url = new URL(signInUrl);
      const port = url.searchParams.get("port");
      const state = url.searchParams.get("state");
      assert.match(state, /^[0-9a-f]{64}$/);
      const response = await fetch(
        `http://127.0.0.1:${port}/auth-callback?code=code-123&state=${state}`,
      );
      callbackStatus = response.status;
      assert.match(await response.text(), /Signed in/);
    },
  });

  assert.equal(callbackStatus, 200);
  assert.deepEqual(credentials, { apiKey: "dk_from_browser", username: "bob", isPro: false });
  assert.deepEqual(saved, credentials);
  assert.deepEqual(exchanges, [{ code: "code-123" }]);
});

test("runSignIn rejects a callback with the wrong state and times out", async (t) => {
  const upstream = await startTestServer(async (request, response) => {
    jsonResponse(response, 200, { api_key: "should_not_be_used" });
  });
  t.after(() => upstream.close());

  let callbackStatus = null;
  await assert.rejects(
    runSignIn({
      baseUrl: upstream.url,
      log: () => {},
      save: async () => {},
      timeoutMs: 400,
      openBrowser: async (signInUrl) => {
        const url = new URL(signInUrl);
        const port = url.searchParams.get("port");
        const response = await fetch(
          `http://127.0.0.1:${port}/auth-callback?code=code-123&state=${"0".repeat(64)}`,
        );
        callbackStatus = response.status;
      },
    }),
    (error) => error instanceof SignInError && /timed out/.test(error.message),
  );
  assert.equal(callbackStatus, 400);
});

test("runSignIn surfaces exchange failures to the callback and caller", async (t) => {
  const upstream = await startTestServer(async (request, response) => {
    await readJsonBody(request);
    jsonResponse(response, 400, { error: { message: "expired" } });
  });
  t.after(() => upstream.close());

  let callbackStatus = null;
  await assert.rejects(
    runSignIn({
      baseUrl: upstream.url,
      log: () => {},
      save: async () => {},
      openBrowser: async (signInUrl) => {
        const url = new URL(signInUrl);
        const port = url.searchParams.get("port");
        const state = url.searchParams.get("state");
        const response = await fetch(
          `http://127.0.0.1:${port}/auth-callback?code=code-123&state=${state}`,
        );
        callbackStatus = response.status;
      },
    }),
    (error) => error instanceof SignInError && /expired/.test(error.message),
  );
  assert.equal(callbackStatus, 400);
});

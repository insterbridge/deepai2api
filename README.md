# deepai2api

OpenAI-compatible API server for the **DeepAI Code** hosted-model gateway.

`deepai2api` gives you a local `/v1` endpoint backed by DeepAI's hosted-model
gateway, so OpenAI SDKs and chat clients can use that gateway without the
desktop app.

**Model identity:** gateway model IDs and metadata are DeepAI-reported labels,
not independently authenticated identities. This project does not authenticate
the actual model provider or weights behind a route. Response fingerprints,
self-identification, and reasoning output do not establish model identity.

- **Zero dependencies** — Node.js built-ins only.
- **OpenAI wire format** — `/v1/chat/completions`, `/v1/responses`, `/v1/models`.
- **Streaming** — upstream SSE is passed through as it arrives.
- **Anonymous access observed** — pre-publication tests succeeded without an
  account for `glm-5.3-flash` and `deepseek-v4.1-flash`; availability can change.
- **Optional sign-in** — `deepai2api login` uses DeepAI's own desktop sign-in
  flow to obtain an API key, unlocking the signed-in lane catalog and your
  daily Theos allowance.
- **Account pool** — add multiple DeepAI accounts and choose `failover`
  (skip rejected/limited keys) or `rotate` (one account per request).
- **Local by default** — binds `127.0.0.1`, optional bearer-token protection.

## Requirements

- Node.js **18.17+** (Node 20/22/24 recommended)
- No `npm install` step; there are no dependencies.

## Quick start

```bash
# Try the anonymous route (upstream availability can change)
node bin/deepai2api.mjs serve
```

The server prints:

```
OpenAI-compatible endpoint: http://127.0.0.1:8787/v1
DeepAI account:             anonymous free tier (glm-5.3-flash only)
```

### Sign in for the full catalog

```bash
node bin/deepai2api.mjs login
```

A browser opens DeepAI's own sign-in page. It supports **Google**, **Apple**, and
email, and has a **Sign up** option, so you can create a new DeepAI account in
the same flow; verify your email first if DeepAI asks, then return to the tab. After you authenticate, DeepAI redirects
to a loopback callback, the CLI exchanges the one-time code for an API key, and
saves it to `~/.config/deepai2api/config.json` (mode `0600`). No Windows app or
Wine is involved.

On a headless machine, use `--no-open` and complete the URL from another browser
via SSH forwarding if needed. The CLI keeps waiting while you create the account
or verify your email.

To add another account, run login again with a label:

```bash
node bin/deepai2api.mjs login --label second
```

DeepAI's page uses the browser's existing session, so sign out of DeepAI first
or use a private window if you want a different social account.

You can also save a key you obtained elsewhere:

```bash
node bin/deepai2api.mjs set-key <deepai-api-key>
```

The key is verified against DeepAI before being saved. `--no-verify` skips the
check.

### Run with a client token

```bash
node bin/deepai2api.mjs serve --token sk-local
```

Clients must then send `Authorization: Bearer sk-local` (or `x-api-key:
sk-local`). This token is local to `deepai2api`; it is not the DeepAI key.

## Use it

### curl

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "glm-5.3-flash",
    "messages": [{"role": "user", "content": "Say hello in one sentence."}],
    "stream": false
  }'
```

### OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="unused",  # or the --token value if you enabled one
)

response = client.chat.completions.create(
    model="glm-5.3-flash",
    messages=[{"role": "user", "content": "Write a haiku about proxies."}],
)
print(response.choices[0].message.content)
```

### OpenAI JavaScript SDK

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8787/v1",
  apiKey: "unused",
});

const response = await client.chat.completions.create({
  model: "glm-5.3-flash",
  messages: [{ role: "user", content: "Hello" }],
  stream: true,
});

for await (const chunk of response) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}
```

### Multiple accounts

Add accounts with `account add` (labels are optional):

```bash
node bin/deepai2api.mjs account add <key-one> --label primary
node bin/deepai2api.mjs account add <key-two> --label backup
node bin/deepai2api.mjs account list
node bin/deepai2api.mjs account strategy failover   # or: rotate
```

`accountStrategy` controls routing:

- **`failover`** (default) tries accounts in configuration order. A `401`/`402`/
  `403`/`429`/`5xx` response puts that account in cooldown and retries the
  request with the next account: 5 minutes for auth, 10 for payment,
  `Retry-After` for rate limits (6 hours for an explicit daily limit), and 15
  seconds for upstream errors. The request is retried only before any response
  bytes reach the client, so streaming is safe.
- **`rotate`** advances one account per request, still preferring accounts that
  are not cooling down. Rotation state is in memory.

```json
{
  "accounts": [
    { "label": "primary", "apiKey": "..." },
    { "label": "backup", "apiKey": "..." }
  ],
  "accountStrategy": "failover"
}
```

When `accounts` is non-empty it is authoritative; the legacy single `apiKey`
is ignored. `serve --api-key <key>` uses only that key for the current run.
`account list`, `account remove <label|1-based-index>`, and `account clear`
manage the pool; `logout` removes all saved credentials.

A running server picks up account changes without dropping requests: send
`SIGHUP` (`systemctl --user reload deepai2api.service`, or `kill -HUP <pid>`).
In-flight requests finish on their old account; new requests use the new pool.

`/v1/accounts` lists the pool and cooldowns without keys. `/v1/usage` reports
the balance for the account that last served a request (or the next one when
none has), plus the `strategy`, `active_account`, and per-account metadata.

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1/models` | Catalog in OpenAI `list` format. Includes `default_model` and extra metadata (`context_window`, `max_tokens`, `reasoning`, `tier`, `premier`, `theos_per_request`, `api`). |
| `GET` | `/v1/models/{id}` | One model or `404 model_not_found`. |
| `POST` | `/v1/chat/completions` | Chat Completions, with SSE streaming. |
| `POST` | `/v1/responses` | OpenAI Responses API, for models marked `"api": "openai-responses"` (for example `gpt-6-astra`). |
| `GET` | `/v1/usage` | Account summary and Theos allowance for the active account; includes pool metadata when multiple accounts are configured. |
| `GET` | `/v1/accounts` | Account labels, key fingerprints, cooldowns, and availability. |
| `GET` | `/health` | Liveness, sign-in state, account count, and strategy. |
| `GET` | `/` | Endpoint index. |

`/models`, `/chat/completions`, `/responses`, `/usage`, and `/accounts` (without
the `/v1` prefix) are also accepted. CORS preflight is supported, so
browser-based tools can call the server directly. Chat responses include
`X-DeepAI2API-Account` (the pool label that served the request) and
`X-DeepAI2API-Strategy`.

### Errors

- Upstream errors keep their status and OpenAI-style JSON body (for example
  `402 pro_required`, `401 auth_required`, `theos_exhausted`, `429` with
  `Retry-After`).
- `GET /v1/usage` caches the account summary for 60 s and the Theos allowance for
  5 min. `?refresh=1` asks for a fresh check-in, at most once per 60 s. DeepAI's
  `/theos` is a check-in endpoint with a daily restart budget; after
  `check_in_refused` the server keeps the last known allowance, returns the
  error, and waits until the daily refresh before trying again.

## omp plugin

`omp-plugin/` is an omp extension that registers the local server as the
`deepai/...` provider, displays the Theos balance in the status line, and adds a
Tern-compatible `/deepai-code` panel with frontier and unmetered model rates,
plus a `/deepai-code footer [on|off]` toggle for the DeepAI credit status line.

| Env | Default | Meaning |
| --- | --- | --- |
| `DEEPAI2API_AUTOSTART` | `1` | Set `0` to never spawn the server |
| `DEEPAI2API_USAGE_TTL_MS` | `60000` | Plugin's usage request cache (server also caches: 60s account, 5min Theos) |
| `DEEPAI2API_NODE` | `node` | Node executable used for autostart |
| `DEEPAI2API_STATE_DIR` | `~/.omp/agent` | Model snapshot and server log directory |

When `deepai2api.socket` is enabled, systemd owns the listening socket and
starts `deepai2api.service` on the first connection. The server exits after
sixty seconds without a request and systemd restarts it on the next request.
The plugin no longer needs an idle heartbeat.

Run from the repository root:

```bash
omp plugin link "$PWD/omp-plugin"
omp plugin doctor
# restart the deepai2api server, then restart omp/Tern
# /model -> deepai/...
```

See [`omp-plugin/README.md`](omp-plugin/README.md) for commands, configuration,
portable systemd installation instructions, and Tern details. The systemd
service is a template: replace `@CHECKOUT_DIR@` and `@NODE_EXECUTABLE@` in the
installed unit before enabling its socket.

Historical pre-publication measurements were consistent with DeepAI-side
**automatic prefix caching**, without an explicit cache key. On the gateway
route labeled `gpt-6-luna`, a repeated 20k-token prefix reported `cached_tokens`
on the second call, in block-sized increments (1024, 4992, 20032). It did not
appear below roughly 5k prompt tokens in those tests, and was also observed
without `prompt_cache_key` and `X-Session-Affinity`, or when a different account
sent the same prefix. The measurement date was not recorded; these observations
do not guarantee current cache policy, cross-account reuse, or model identity.

DeepAI's own gateway also refuses some installations outright with `400
"This request is not one DeepAI Code sends"`. That is account-scoped, not a
payload problem, so it is retryable under `failover`: the next account has a
different instance id and can succeed. Payload-shaped 400s (`invalid_model`,
multimodal rejections) are not retried.

The plugin still sends a stable `X-Session-Affinity` (forwarded as
`prompt_cache_key` when unset). Whether it pins a session to a backend or
improves cache hit rates is not verified.

## Configuration

Settings are resolved from `~/.config/deepai2api/config.json`, then environment
variables, then CLI flags.

| Setting | Env | CLI | Default |
| --- | --- | --- | --- |
| Accounts | `DEEPAI2API_ACCOUNTS` (comma keys or JSON) | `account add/remove` | `accounts` in config, else `apiKey` |
| Account strategy | `DEEPAI2API_ACCOUNT_STRATEGY` | `account strategy` | `failover` |
| Idle auto-stop | `DEEPAI2API_IDLE_EXIT_MS` | `serve --idle-exit-ms` | `0` (disabled) |
| Image input | `DEEPAI2API_MULTIMODAL` | `serve --multimodal` / `--no-multimodal` | verified-only |

For the systemd on-demand case, the unit in `systemd/deepai2api.service`
sets the idle timeout to 60 seconds; systemd starts the service on the first
connection and the service exits after it goes idle.

`DEEPAI2API_BASE_URL` must be `https://` except for loopback test servers.

## How it works

DeepAI Code's desktop app exposes hosted models through an OpenAI-shaped
endpoint:

- `GET  /deepai_code/models`
- `POST /deepai_code/chat/completions`
- `POST /deepai_code/responses`
- `GET  /deepai_code/theos` (daily allowance)
- `POST /deepai_code/desktop_auth/exchange/` (one-time sign-in code → API key)

`deepai2api` speaks those endpoints. When an API key is configured it adds
DeepAI's lane headers (`X-DeepAI-Code-Theos`, a per-process instance id) plus
the `Api-Key` header, mirroring the desktop client. DeepAI serves exactly one
lane revision at a time and retires the previous one with
`426 lane_version_unsupported`; the client then probes for the accepted
revision, adopts it (persisted in the usage cache), and replays the request, so
a lane rotation heals without a code change. The `/theos` claim also
carries `X-DeepAI-Code-Machine`, a SHA-256 digest of a stable machine
identifier; without it the endpoint answers `403 machine_required` and grants no
daily Theos. Chat and model traffic omit that header: DeepAI rejects a chat body
without a system message when the machine header is present. Without a key the
client deliberately omits the lane header: DeepAI's free legacy path rejects
lane traffic with `auth_required`, while the same free models work without it.

The Desktop sign-in flow is reimplemented as a loopback RFC 8252 callback with a
random `state`, a one-time code, and the same exchange endpoint the app uses.

## Images

In tests on **2026-11-09**, DeepAI's catalog advertised
`input: ["text","image"]`, but image requests failed with
`ValueError: Received multimodal data but multimodal processing is not enabled`
for all 22 models tested (unmetered and frontier). A 2026-11-04 log instead
showed an image request reaching the context-length check, consistent with
image-token accounting being enabled then; it was not a successful vision
response. These are historical observations of the tested routes, not a
guarantee that every account or current backend has the same restrictions.

Because a wrong image claim makes clients attach images that can only fail (and
prevents a router from sending the image to a model that can actually see it),
image input is advertised **only after this process verifies an image success**
for that model. Concretely:

- default: `/v1/models` reports `["text"]` for every model; an image request is
  rejected locally with `400 multimodal_unsupported` and never reaches DeepAI;
- `--multimodal` (`DEEPAI2API_MULTIMODAL=1`): trust the catalog. A rejected image
  marks that model text-only; a successful image marks it verified;
- `--no-multimodal` (`DEEPAI2API_MULTIMODAL=0`): always text-only.

Verifications persist in the usage cache (`visionVerified` / `visionDenied`), so
a restart does not re-send a known-bad image and does not forget a model that
works. To test whether a route now accepts images, run one image request with
`--multimodal`; success persists its verified status. A past success does not
guarantee future upstream image support.

Text requests are unaffected.

## Model access

The catalog IDs, capabilities, rates, and other upstream metadata are reported
by DeepAI, not independently authenticated provider or weight identities. The
catalog is fetched live from DeepAI and cached locally for 60 seconds. Access
depends on your DeepAI account and upstream policy:

- **Unmetered models** (`theosPerRequest: "0"`) are reported as costing zero
  Theos. In pre-publication tests (date not recorded), anonymous access worked
  for `glm-5.3-flash`; `deepseek-v4.1-flash` also worked on the free legacy
  path but was not listed by the legacy catalog. These are observations, not
  guarantees of current anonymous availability.
- **Frontier models** (`premier: true`, for example `claude-fable-5-1`,
  `claude-opus-5-5`, `gpt-6-astra`) are metered in Theos. The catalog carries a
  typical per-request price; actual charges depend on token usage.
  `deepai2api models` prints the current rates.
- DeepAI advertises up to 250 Theos/day for a free account, and Pro adds 200
  more (up to 450/day). That number is a ceiling, not a constant: `/theos`
  returns a per-account `granted` for the current period, and observed grants
  differ between accounts (for example 164 and 225 in the same cycle). The
  proxy passes `granted` through verbatim and never caps or recomputes it.
  Balances refresh 24 hours after that account's last grant, and unused Theos
  do not carry over. `GET /v1/usage` shows each account's summary and
  allowance.
- The proxy does not impose its own plan gate. Anonymous frontier calls return
  `402 pro_required` or `401 auth_required` from DeepAI, and an exhausted
  balance returns `theos_exhausted`; these responses pass through unchanged.
- DeepAI's `/theos` endpoint is a check-in heartbeat, not a cheap billing poll.
  If it refuses (`check_in_refused`), the server keeps the last known balance
  and backs off until the daily refresh; the usage panel shows the balance as
  `last known`/`stale`. Chat traffic is unaffected. A `machine_required`
  refusal means the account did not send a machine identity: turn it on with
  `deepai2api account machine-header <label> on` (or pin a per-account id with
  `account machine <label> <id>`) and reload the server. A
  `lane_version_unsupported` (426) refusal means DeepAI rotated its lane
  revision; the client finds the accepted one and retries automatically.

DeepAI changes catalogs, limits, and model names regularly; `deepai2api models`
shows the gateway's current view, subject to the local catalog cache.

## Security

- The default bind address is loopback. If you bind to `0.0.0.0` without
  `--token`, the server warns that anyone on the network can spend your quota.
- CORS is enabled so browser clients can call the server. Without `--token`,
  any web page that can reach loopback could spend your DeepAI quota; set a
  token if that matters.
- The saved DeepAI key is written with mode `0600`; the config directory is
  `0700`. The last-known usage cache is `~/.config/deepai2api/usage-cache.json`
  (mode `0600`) and contains no API key or check-in nonce.
- Server tokens are compared in constant time.
- Request bodies are capped at 32 MiB, matching the desktop app's model
  transport limit.
- Upstream requests refuse redirects.

## Development

```bash
npm test          # node --test, no dependencies
```

The test suite uses fake loopback upstream servers and never touches DeepAI.

## Limitations

- Text/image chat and Responses API only; no embeddings or audio endpoints.
- No `/v1/completions` (legacy prompt completion); use chat completions.
- Anonymous mode cannot use frontier (Theos-metered) models or models that
  require sign-in.
- This project is not affiliated with DeepAI. Use it in accordance with
  DeepAI's terms of service.

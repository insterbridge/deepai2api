# omp-deepai2api

An **omp extension** for [deepai2api](../README.md). It turns the local
`deepai2api` HTTP server into an omp provider and surfaces DeepAI's Theos
balance and per-model rates, including in Tern.

- Registers the `deepai/...` provider (`openai-completions` and
  `openai-responses` models from the local server).
- Shows the active account's Theos balance and per-turn spend in the footer;
  with multiple accounts, shows every label/balance and marks the active route.
- Reports each account's cached daily Theos limit through omp's native usage provider.
- `/deepai-code` panel lists per-account balances, refresh times, availability,
  cooldowns, and errors, alongside frontier rates and unmetered models.
- Tern-compatible panel: `focused` + a readonly `editor` focus target +
  `handleNativeEvent` for the Close button.

## Install

Run these commands from the repository root (not from `omp-plugin/`):

```bash
omp plugin link "$PWD/omp-plugin"
omp plugin doctor
```

Restart the `deepai2api` server (so the usage/check-in cache is active) and
restart omp/Tern (extensions load at session start). Then `/model` shows
`deepai/...` entries.

The provider talks to the `deepai2api` server at `http://127.0.0.1:8787` by
default. If the server is not running, the plugin starts
`../bin/deepai2api.mjs serve` (the repository checkout). If the plugin lives
elsewhere, set `DEEPAI2API_BIN` or `DEEPAI2API_HOME`.

For frontier models and the daily Theos allowance, sign in once:

```bash
node bin/deepai2api.mjs login
# or set a key
node bin/deepai2api.mjs set-key <key>
```

The plugin never reads the DeepAI API key; it only talks to the local server.
It reads the local server token (if any) from
`~/.config/deepai2api/config.json`.

## Commands

| Command | Description |
| --- | --- |
| `/deepai-code` | Status, Theos balance, and all model rates |
| `/deepai-code credits` | Balance, daily grant, refresh time |
| `/deepai-code models` | Frontier and unmetered model rates |
| `/deepai-code rates` | Alias for `models` |
| `/deepai-code refresh` | Re-check server, catalog, and usage; re-register models |
| `/deepai-code start` | Start the local server if it is not running |
| `/deepai-code login` | Print the sign-in command and key location |
| `/deepai-code footer [on\|off\|status]` | Toggle the DeepAI credit footer |
| `/deepai-code help` | Command list |

The panel is scrollable (`↑`/`↓`, `j`/`k`, PageUp/PageDown). `esc`, `q`, or
the Close button dismisses it.

### `/deepai-code footer` — credit-footer toggle

`/deepai-code footer` hides or shows the DeepAI credit status line (the Theos
balance and turn spend), not the built-in cwd/model footer:

```text
/deepai-code footer          # toggle
/deepai-code footer off      # hide the DeepAI credit footer
/deepai-code footer on       # show it again
/deepai-code footer status   # current state
```

The state lives in `~/.omp/agent/deepai-footer.json` and persists across
sessions. It controls only the DeepAI footer; CodeBuddy has its own
`/codebuddy-accounts footer` toggle.

## Status line

While idle with one account:

```
✧ 200.00/200.00 Theos
```

With two accounts, both balances and the active route are shown:

```
✧ primary -8.71 / 200.00 Theos (overage) · overage · backup (active) 200.00 / 200.00 Theos · ready · failover
```

`/deepai-code` shows the same pool in a scrollable panel, with refresh times,
check-in errors, cooldowns, and whether each account's backend supports images.

After a frontier turn:

```
✧ 197.00/200.00 Theos · −3.00 turn · −3.00 session
```

Unmetered models never spend Theos; they show no turn debit. If the daily grant
refreshes mid-turn, the balance increase is not counted as negative spend.

## Model rates

DeepAI's catalog is split into two tiers:

- **Frontier** models (`premier: true`) are metered in Theos. The displayed
  `~N Theos/req` is DeepAI's typical per-request price; actual charges depend on
  token usage and can be higher for long tasks.
- **Unmetered** models (`theosPerRequest: "0"`) cost zero Theos.

The plugin never labels frontier models "Pro". DeepAI's `premier` flag means
frontier/metered, not a Pro subscription gate. Free accounts get DeepAI's daily
Theos allowance; DeepAI Pro adds more. See the main project README for details.

omp also receives a usage provider (`Daily Theos`, unit `credits`) so the
native usage views can show the same balance. Background usage polls are
cached for 60s; an active turn refreshes every 15s for the live footer.

## Tern

The overlay uses the same two-gate pattern as `omp-codebuddy-oauth`:

- `focused: false` on the component so pi-tui's `isFocusable()` accepts it.
- `describe()` returns a `col` containing a readonly `editor` node and a Close
  action row.

Tern's `focusTarget()` only accepts `editor`/`input` nodes; without the editor
node the panel renders but never receives Esc/arrow keys. `handleNativeEvent`
handles the Close action (`action` + `act: "close"`) and editor `send`.

The unit tests check the focus target with the same `findEditor` walk Tern uses:

```bash
cd omp-plugin
node --test
```

## Configuration

The plugin resolves the local server from `DEEPAI2API_*` environment variables,
then `~/.config/deepai2api/config.json` (`host`, `port`, `token`), then defaults.

| Env | Default | Meaning |
| --- | --- | --- |
| `DEEPAI2API_URL` | `http://127.0.0.1:8787` | Local server origin |
| `DEEPAI2API_TOKEN` | config `token` | Local server bearer token |
| `DEEPAI2API_BIN` | auto | Path to `bin/deepai2api.mjs` for autostart |
| `DEEPAI2API_HOME` | auto | Directory containing `bin/deepai2api.mjs` |
| `DEEPAI2API_AUTOSTART` | `1` | Set `0` to never spawn the server |
| `DEEPAI2API_USAGE_TTL_MS` | `60000` | Plugin's usage request cache (server also caches: 60s account, 5min Theos) |
| `DEEPAI2API_NODE` | `node` | Node executable used for autostart |
| `DEEPAI2API_STATE_DIR` | `~/.omp/agent` | Model snapshot and server log directory |

Multiple DeepAI accounts are managed by the server, not the plugin:
`deepai2api account add <key>` and `deepai2api account strategy failover|rotate`.
The footer/panel shows the account that last served a request (or the next one
when none has), using the server's `/v1/usage` response.

For a systemd user session, install the socket-activated units **from the
repository root**. The service template is not runnable until you substitute
its paths:

```bash
# Record the absolute checkout directory and the actual Node executable:
pwd -P
node -p 'process.execPath'
mkdir -p "$HOME/.config/systemd/user"
cp -- systemd/deepai2api.socket systemd/deepai2api.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user edit --full deepai2api.service
# Save the path substitutions described below before enabling the socket.
systemctl --user daemon-reload
systemctl --user enable --now deepai2api.socket
```

In the editor, replace **both** occurrences of `@CHECKOUT_DIR@` with the
absolute checkout path printed by `pwd -P`, and `@NODE_EXECUTABLE@` with the
absolute executable printed by Node. A user service does not inherit your
interactive shell's PATH or Node version-manager setup. `WorkingDirectory`
sets the service's cwd to the checkout; `ExecStart` also uses an absolute
script path. Their path syntax differs:

- `WorkingDirectory=` takes the whole value as one path. **Do not quote it**;
  spaces, double quotes, dollar signs, and backslashes in the path are literal.
  Write a literal `%` as `%%`. If the path ends in a backslash, append `/` so
  the backslash does not become a unit-file line continuation.
- `ExecStart=` splits command arguments. Keep the template's double quotes so
  spaces stay inside each path. Within those quotes, write a literal backslash
  as `\\`, a double quote as `\"`, a `%` as `%%`, and a `$` as `$$`.

These are systemd values, not shell commands: substitute absolute paths, not
`~`, `$HOME`, command substitution, or shell-style single-quote escaping.

Do not enable the socket with placeholders still present. If you move the
checkout or remove that Node installation, edit the installed service again
and run `systemctl --user daemon-reload` before its next start.

systemd then owns `127.0.0.1:8787` and starts `deepai2api.service` on the
first request. The service exits after sixty seconds idle and systemd starts
it again on the next request. The plugin's fallback spawn remains available
when systemd socket activation is not installed.

## Troubleshooting

- **`deepai` model missing after install** — restart omp/Tern; extensions load
  at session start. Check `omp plugin doctor`.
- **`401 invalid_api_key` from the local server** — the server has a `--token`
  that is not in the config file. Set `DEEPAI2API_TOKEN`.
- **`anonymous` in the panel** — run `deepai2api login` (or `set-key`), then
  `/deepai-code refresh`. Check `node .../bin/deepai2api.mjs models --api-key <key>`.
- **`Theos unavailable` / `check_in_refused`** — DeepAI limits how often a code
  install may restart its check-in. The server keeps the last known balance and
  waits until the daily refresh; chat still works. Restart `deepai2api` after
  updating so the cache/backoff applies, and do not poll `/theos` manually.
- **Server did not start** — check `~/.omp/agent/deepai2api-server.log` and set
  `DEEPAI2API_BIN` to the absolute `bin/deepai2api.mjs`.
- **Panel renders but Esc does nothing** — the panel must keep the `editor` node
  in `describe()`; do not replace it with text/col. See
  `omp-plugin/src/panel.js`.

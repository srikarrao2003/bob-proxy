# bob-proxy

A tiny local proxy that lets **OpenCode**, **Claude Code**, and **Pi** use
**IBM Bob** as their model.

```
OpenCode     ──OpenAI /v1/chat/completions──►  bob-serve  ──HTTP──►  api.us-east.bob.ibm.com/inference/v1
Pi           ──OpenAI /v1/chat/completions──►  (127.0.0.1)            (Bob, as a plain OpenAI model)
Claude Code  ──Anthropic /v1/messages───────►  translates Claude Code
(tools,                                        to/from OpenAI)
 permissions,
 file edits)
```

OpenCode and Pi keep the entire agent loop: system prompt, tools, permissions,
file reads, edits, shell. Bob only answers as a model and returns normal OpenAI
`tool_calls`. Claude Code does the same through an Anthropic-compatible
endpoint; the proxy translates requests, responses, streaming, and tool calls.
The proxy does not rewrite prompt semantics, spawn `bob run`, or keep sessions.
It also records the token usage and credits Bob reports for each call, so you
can see what a session cost.

## Architecture

![bob-proxy architecture: OpenCode, Claude Code, and Pi talk to the local bob-proxy on 127.0.0.1:8787, which forwards to the IBM Bob inference API](images/bob-proxy-architecture.png)

Editable vector source: [`images/bob-proxy-architecture.svg`](images/bob-proxy-architecture.svg).

## Requirements

| Item | Value |
|---|---|
| Node | >= 20 |
| `BOB_API_KEY` | already used by Bob Shell (`bob_prod_…`) |
| OpenCode | v2.x (optional) |
| Claude Code | `claude --version` (optional) |
| Pi | `pi --version` (optional) |

## Installation

Install globally from npm:

```bash
npm install -g @srikarrao2003/bob-proxy
bob-proxy --version
```

This installs the latest published version. Then configure a client and start the proxy:

```bash
bob-proxy install opencode      # or: bob-proxy install claude / install pi
bob-proxy start
```

### Update to latest version

```bash
npm update -g @srikarrao2003/bob-proxy
```

### Uninstall

```bash
npm uninstall -g @srikarrao2003/bob-proxy
```

## Alternative: Install from GitHub release

Each tagged release ships a prebuilt npm tarball. Install it globally:

```bash
npm install -g https://github.com/srikarrao2003/bob-proxy/releases/latest/download/bob-proxy.tgz
bob-proxy --version
```

Pin a specific version instead of "latest":

```bash
npm install -g https://github.com/srikarrao2003/bob-proxy/releases/download/v1.0.0/bob-proxy-1.0.0.tgz
```

## Development: Install from source

After cloning, link the package once so the `bob-proxy` command is on your PATH:

```bash
git clone https://github.com/srikarrao2003/bob-proxy.git
cd bob-proxy
npm link
bob-proxy --version
```

If you would rather not install anything globally, every command also works
through the repo:

```bash
node bob-proxy.mjs start       # or
npm start                      # foreground proxy
npm run status | stop | check
```

You only need to link once. Re-run `npm link` after moving the repo.

## Install (one command)

Run this right after installing OpenCode:

```bash
bob-proxy install opencode
# equivalent: ./install.sh
```

The installer prepares everything in one pass:

- verifies `opencode` is on PATH,
- pre-installs/checks the bundled MCP servers (`context7`, `deepwiki`, `sequential-thinking`),
- installs `config/opencode.providers.jsonc` as `~/.config/opencode/opencode.jsonc`,
  merging it with any existing config and backing that config up first,
- installs the remote SSH plugin (`plugins/remote.ts`) to `~/.config/opencode/plugins/`,
- adds the pinned dynamic context pruning plugin (`@tarquinen/opencode-dcp`) to the
  OpenCode `plugins` list and installs a tuned `config/dcp.jsonc` to
  `~/.config/opencode/dcp.jsonc`,
- removes the previous local `prune-context.ts` plugin if it is still installed,
- installs the remote SSH agent (`config/agent/remote.md`) to `~/.config/opencode/agent/`,
- offers to install [lean-ctx](https://github.com/yvgude/lean-ctx) (recommended,
  asked interactively): a local context gateway that compresses tool output and
  adds the `ctx_*` MCP tools.

Useful flags:

| Flag | Meaning |
|---|---|
| `--force` | Replace `opencode.jsonc` with the template instead of merging |
| `--dry-run` | Show what would be written, change nothing |
| `--skip-mcp` | Do not pre-install or probe MCP servers |
| `--lean-ctx` | Install lean-ctx without asking (recommended) |
| `--no-lean-ctx` | Do not install lean-ctx |

Set `OPENCODE_CONFIG_DIR` to install into a different config directory.

## Run

With the CLI linked (see [Get the CLI](#get-the-cli)), start the proxy in the
background:

```bash
export BOB_API_KEY="..."        # same key Bob Shell uses
export BOB_PROXY_KEY="local"    # any value; OpenCode sends it as a dummy bearer
bob-proxy start
```

`start` detaches from your shell, so you can keep using the terminal. It prints
the URL and writes logs to `~/.local/state/bob-proxy/bob-proxy.log`.

**Authentication Validation**: The `start` and `restart` commands now automatically
validate your `BOB_API_KEY` before starting the proxy. If authentication fails
(e.g., expired key, invalid credentials, or missing w3id access), you'll see a
clear error message. To obtain or refresh your Bob API key:

1. Log in to https://bob.ibm.com with your IBM w3id credentials
2. Navigate to your account/profile settings
3. Generate a new API key
4. Export it as `BOB_API_KEY` in your shell

The validation checks:
- API key is set and properly formatted
- Key is valid and not expired
- Your account has access to a Bob instance
- Instance and team permissions are correct

### Commands

| Command | Behaviour |
|---|---|
| `bob-proxy start` | Start the proxy in the background |
| `bob-proxy stop` | Stop the background proxy |
| `bob-proxy restart` | Restart the background proxy |
| `bob-proxy status` | Show whether it is running, plus gateway, profile and models |
| `bob-proxy logs [-f]` | Print (or follow with `-f`) the proxy log |
| `bob-proxy check` | Smoke-test the running proxy (same checks as `npm run smoke`) |
| `bob-proxy run` | Run in the foreground (same as `npm start`) |
| `bob-proxy install opencode` | Install the OpenCode config (same as `./install.sh`) |
| `bob-proxy install claude` | Install the Claude Code config (same as `./install-claude.sh`) |
| `bob-proxy install pi` | Install the Pi coding agent config (same as `./install-pi.sh`) |
| `bob-proxy usage [session] [--json]` | Show recorded token usage |
| `bob-proxy --version` / `--help` | Version / usage |

Without `npm link`, `node bob-proxy.mjs <command>` works the same way, and the
`npm run` aliases (`npm start`, `npm run stop`, `npm run status`, `npm run check`)
delegate to it.

The proxy starts on `http://127.0.0.1:8787` and calls `/admin/v1/profile` once to
pick up your Bob instance and team, then forwards every model call upstream.

## Configure OpenCode

`./install.sh` handles this for you. It writes
[`config/opencode.providers.jsonc`](config/opencode.providers.jsonc) to
`~/.config/opencode/opencode.jsonc` (the file OpenCode actually loads) and
merges it with any existing config.

The template contains:

- the `bob` provider (`bob/premium`),
- MCP servers `context7`, `deepwiki`, and `sequential-thinking`,
- the pinned `@tarquinen/opencode-dcp` plugin and a `compress` permission rule,
- the base permission rules used by this setup.

If you prefer to merge it by hand, add the `bob` entry under `providers` and the
MCP servers under `mcp.servers`. Then select Bob:

```bash
opencode models | grep bob         # bob/premium
opencode run -m bob/premium "explain this repo"
# or inside the TUI: /models → Bob Premium
```

## Claude Code

bob-serve also serves the Anthropic Messages API, so Claude Code can use Bob
with the same supporting features:

```bash
cd bob-proxy
./install-claude.sh
# or, once the CLI is linked: bob-proxy install claude
```

The installer writes `~/.claude/settings.json` (endpoint, token, model aliases,
starting permission mode, permissions, hooks), registers the MCP servers in
`~/.claude.json`, and installs the remote-SSH MCP server and hooks to
`~/.claude/bob-proxy/`. It also offers to install
[lean-ctx](https://github.com/yvgude/lean-ctx) (recommended): its context gateway
and `ctx_*` MCP tools work in Claude Code too. Sessions start in accept edits
mode because auto mode's classifier runs at Anthropic and cannot reach a
Bob-backed proxy; see
[`docs/claude-code.md`](docs/claude-code.md#permission-mode). Then start the
proxy as usual and launch Claude Code:

```bash
export BOB_API_KEY="..."
export BOB_PROXY_KEY="local"
bob-proxy start

claude
```

MCP servers, permission rules, the remote SSH workflow, and usage tracking all
carry over. DCP is intentionally not installed: Claude Code has no equivalent
plugin. See [`docs/claude-code.md`](docs/claude-code.md) for the feature mapping,
model routing, remote SSH usage, verification, and uninstall steps.

## Pi coding agent

Pi speaks OpenAI-compatible chat completions natively, so it talks directly to
the same `/v1/chat/completions` endpoint OpenCode uses:

```bash
cd bob-proxy
./install-pi.sh
# or, once the CLI is linked: bob-proxy install pi
```

The installer adds the `bob` provider (model `bob/premium`) to
`~/.pi/agent/models.json`, sets it as Pi's default provider/model when no
default is configured, registers the MCP servers in `~/.pi/agent/mcp.json`,
and installs the remote-SSH MCP server to `~/.pi/agent/bob-proxy/`. It also
offers to install [lean-ctx](https://github.com/yvgude/lean-ctx) (recommended).
Then start the proxy as usual and launch Pi:

```bash
export BOB_API_KEY="..."
export BOB_PROXY_KEY="local"
bob-proxy start

pi
# or: pi --model bob/premium "explain this repo"
```

Pi sessions are recorded in the same usage log and tagged with client `pi`.
See [`docs/pi.md`](docs/pi.md) for the generated config, flags, model routing,
verification, and uninstall steps.

## Remote SSH plugin

`./install.sh` also installs [`plugins/remote.ts`](plugins/remote.ts) and
[`config/agent/remote.md`](config/agent/remote.md).

The plugin adds two tools:

| Tool | Behaviour |
|---|---|
| `ssh_connect` | Opens an SSH ControlMaster connection to a host from `~/.ssh/config` |
| `ssh_disconnect` | Closes it and returns to local execution |

While connected, `bash`/`shell` commands are wrapped and run on the remote host,
and local file tools (`read`, `write`, `edit`, `glob`, `grep`) are disabled. The
agent file wires the phrases `ssh <host>` and `local` to those tools.

## Verify

With the proxy running:

```bash
bob-proxy check        # or: npm run smoke
```

Checks `/health`, `/v1/models`, a text completion, and a native tool call.

## Token usage and cost

Bob bills a flat **$2.00 per million tokens** — input, output, cached and uncached
alike. A call costs exactly `(prompt_tokens + completion_tokens) × 0.000002` USD,
which Bob returns as `usage.credits`. Caching makes calls much faster but does not
reduce the charge.

The model config carries that rate, so OpenCode's own session footer, `session
export` and `stats --cost` show a real dollar amount instead of `0`.

### Where to look

| Want | Command |
|---|---|
| One session, as OpenCode sees it | `opencode session export <session-id>` → `info.tokens`, `info.cost` |
| Live tokens/context in the TUI | the session status footer |
| All sessions, as Bob billed them | `bob-proxy usage` |
| One session, request by request | `bob-proxy usage ses_…` |
| JSON | `bob-proxy usage --json` |
| From the running proxy | `curl -s localhost:8787/usage` (`?session=ses_…` for one) |

The proxy appends one JSON line per model call to
`~/.local/state/bob-proxy/usage.jsonl`, keyed by the
`x-opencode-session-id` header OpenCode sends, with Bob's token counts and credits.
The CLI reads that file directly, so it works while the proxy is stopped.

```
usage     /Users/you/.local/state/bob-proxy/usage.jsonl
34 requests · 3 sessions · 128,442 tokens · $0.256884

SESSION                        MODEL    REQ   INPUT  CACHE-R  CACHE-W  OUTPUT   CREDITS  LAST
ses_deedf401bffekyGk05FrdzX5ed premium     3       3     4210     6739      91 $0.013800  11/25 11:01
ses_def9b1021ffexQwErTyUiOpAs premium     8      22    51200    30716     840 $0.165556  11/25 10:52
```

Use `bob-proxy usage ses_…` to see every request in one session.

## Reducing repeated context

OpenCode sends conversation history with each model request. The installer adds
[`opencode-dcp`](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning)
to the OpenCode `plugins` list and installs a tuned `~/.config/opencode/dcp.jsonc`.

DCP keeps session history intact and replaces stale, closed conversation content
with technical summaries only in the request it sends to the model. It also
deduplicates repeated tool calls and prunes inputs from old errored calls. It
applies to every model, not only Bob.

The shipped config is deliberately conservative so normal sessions are
unaffected:

| Setting | Value | Why |
|---|---:|---|
| `compress.minContextLimit` | `50%` | Reminders start at half the model window |
| `compress.maxContextLimit` | `80%` | Strong compression nudges only near the limit |
| `compress.protectUserMessages` | `true` | Your prompts are never summarized |
| `compress.protectTags` | `true` | `<protect>...</protect>` content is preserved |
| `turnProtection.turns` | `4` | Recent turns stay verbatim |
| `experimental.allowSubAgents` | `false` | Subagents keep full fidelity |
| `autoUpdate` | `false` | Pinned plugin version; no surprise upgrades |

For Bob's 200,000-token window, DCP starts suggesting compression around
100,000 tokens and pushes harder around 160,000. Short and medium sessions keep
their full fidelity, and the percentages adapt automatically to every other
model's window. Because Bob bills cached and uncached tokens at the same rate,
the extra cache misses caused by pruning do not add cost.

The plugin is pinned to `@tarquinen/opencode-dcp@3.2.2` in `opencode.jsonc`. Use
`/dcp` to inspect savings and `/dcp-compress [focus]` to compress manually. Edit
`~/.config/opencode/dcp.jsonc` to tune it; re-running the installer backs up and
replaces that file. DCP is AGPL-3.0 licensed.

This does not change the configured model context or output limits (200,000 and
64,000 tokens), nor does it change the proxy's usage records: those continue to
show the actual tokens Bob reports for each request.

## Routes

| Route | Behaviour |
|---|---|
| `GET /health` | proxy status, resolved Bob profile, model ids |
| `GET /v1/models` | model ids from Bob's `/inference/v1/model/info` |
| `GET /usage` | token/credit totals per session and per model |
| `POST /v1/chat/completions` | forwarded unchanged; JSON and SSE pass through |

Two OpenAI-compatible extras that Bob rejects (`tools[].function.strict` and
`parallel_tool_calls`) are removed before forwarding. Nothing else is touched.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `BOB_API_KEY` | *(required)* | Bob API key |
| `BOB_GATEWAY_URL` | `https://api.us-east.bob.ibm.com` | Bob gateway |
| `BOB_PROXY_PORT` | `8787` | loopback port |
| `BOB_PROXY_HOST` | `127.0.0.1` | keep loopback |
| `BOB_PROXY_KEY` | *(empty)* | if set, require `Authorization: Bearer <key>` |
| `BOB_USAGE_DIR` | `~/.local/state/bob-proxy` | where `usage.jsonl` is written |

If you use a different region, set `BOB_GATEWAY_URL`.

## Releasing (maintainers)

Releases are cut from version tags. The workflow in
[`.github/workflows/release.yml`](.github/workflows/release.yml) checks that the
tag matches `package.json`, runs `npm pack`, and attaches the tarball to the
GitHub release:

```bash
npm version patch          # or minor / major — commits and tags vX.Y.Z
git push --follow-tags
```

Tag `v1.0.0` publishes `bob-proxy-1.0.0.tgz` plus a stable `bob-proxy.tgz`
asset, which is what the "latest" install URL above resolves to.
`src/bob-serve.mjs` reads its version from `package.json`, so there is no second
place to update. To inspect the tarball locally before tagging, run
`npm pack --dry-run`.

Publishing to the npm registry is optional and not required for the tarball
install: remove `"private": true` from `package.json` (and scope or rename the
package if `bob-proxy` is taken), then `npm publish` after tagging.

## Uninstall

Stop the proxy and remove the `bob-proxy` command:

```bash
bob-proxy stop
npm uninstall -g @srikarrao2003/bob-proxy
command -v bob-proxy || echo "bob-proxy removed from PATH"
```

Uninstalling only removes the CLI binary; it does not remove config,
state, or credentials. To remove the client wiring as well:

```bash
# OpenCode: restore the newest backup, then remove the extra files
ls ~/.config/opencode/opencode.jsonc.bak-bob-*
# cp ~/.config/opencode/opencode.jsonc.bak-bob-<ts> ~/.config/opencode/opencode.jsonc
rm -f ~/.config/opencode/plugins/remote.ts \
      ~/.config/opencode/dcp.jsonc \
      ~/.config/opencode/agent/remote.md

# Claude Code: see docs/claude-code.md#uninstall
rm -rf ~/.claude/bob-proxy

# Pi: see docs/pi.md; restore models.json/settings.json/mcp.json backups
rm -rf ~/.pi/agent/bob-proxy

# State (usage records, pid, log) — remove only if you want a clean slate
rm -rf ~/.local/state/bob-proxy
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `BOB_API_KEY is not set` | Export it before `bob-proxy start` |
| `Authentication failed (401/403)` | Your API key is invalid or expired. Log in to https://bob.ibm.com with your w3id and generate a new API key |
| `This account has no Bob instance` | Your IBM account doesn't have access to Bob. Request access through your IBM organization |
| `Connection timeout to Bob API` | Check your network connection or VPN. Verify `BOB_GATEWAY_URL` if using a custom gateway |
| `profile 403` | API key is not a Bob key, or the account has no instance |
| `model/info 403` | Instance/team headers were not resolved; check the startup log |
| Provider shows no models | `BOB_PROXY_KEY` is not exported, or the base URL/port is wrong |
| 401 from OpenCode / Pi | the client's bearer/key must match `BOB_PROXY_KEY` when that variable is set |

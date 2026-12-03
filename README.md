# bob-proxy

A tiny local proxy that lets **OpenCode** use **IBM Bob** as its model.

```
OpenCode  ──HTTP──►  bob-serve  ──HTTP──►  api.us-east.bob.ibm.com/inference/v1
(tools,              (127.0.0.1)            (Bob, as a plain OpenAI model)
 permissions,
 file edits)
```

OpenCode keeps the entire agent loop: system prompt, tools, permissions, file reads,
edits, shell. Bob only answers as a model and returns normal OpenAI `tool_calls`.
The proxy does not rewrite prompts, parse tool calls, spawn `bob run`, or keep
sessions. It does record the token usage and credits Bob reports for each call, so
you can see what a session cost.

## Requirements

| Item | Value |
|---|---|
| Node | >= 20 |
| `BOB_API_KEY` | already used by Bob Shell (`bob_prod_…`) |
| OpenCode | v2.x |

## Install (one command)

Run this right after installing OpenCode:

```bash
cd bob-proxy
./install.sh
```

The installer prepares everything in one pass:

- verifies `opencode` is on PATH,
- pre-installs/checks the bundled MCP servers (`context7`, `deepwiki`, `sequential-thinking`),
- installs `config/opencode.providers.jsonc` as `~/.config/opencode/opencode.jsonc`,
  merging it with any existing config and backing that config up first,
- installs the remote SSH plugin (`plugins/remote.ts`) to `~/.config/opencode/plugins/`,
- installs the context-prune plugin (`plugins/prune-context.ts`) to the same directory,
- installs the remote SSH agent (`config/agent/remote.md`) to `~/.config/opencode/agent/`.

Useful flags:

| Flag | Meaning |
|---|---|
| `--force` | Replace `opencode.jsonc` with the template instead of merging |
| `--dry-run` | Show what would be written, change nothing |
| `--skip-mcp` | Do not pre-install or probe MCP servers |

Set `OPENCODE_CONFIG_DIR` to install into a different config directory.

## Run

```bash
cd bob-proxy
export BOB_API_KEY="..."        # same key Bob Shell uses
export BOB_PROXY_KEY="local"    # any value; OpenCode sends it as a dummy bearer
npm start
```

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
- the base permission rules used by this setup.

If you prefer to merge it by hand, add the `bob` entry under `providers` and the
MCP servers under `mcp.servers`. Then select Bob:

```bash
opencode models | grep bob         # bob/premium
opencode run -m bob/premium "explain this repo"
# or inside the TUI: /models → Bob Premium
```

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

```bash
npm run smoke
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
| All sessions, as Bob billed them | `npm run usage` |
| One session, request by request | `npm run usage ses_…` |
| JSON | `npm run usage -- --json` |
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

Use `npm run usage ses_…` to see every request in one session.

## Reducing repeated context

OpenCode sends conversation history with each model request. The
`prune-context.ts` plugin reduces what is re-sent for Bob **without discarding
information**:

- tool results over a threshold are written to
  `~/.local/state/bob-proxy/context/<hash>.txt` and replaced by a short preview
  plus a `context_recall` key; the full output can be fetched again at any time,
- byte-identical tool results are replaced by a reference to the first copy,
- terminal escape codes are stripped from captured output,
- the oldest-pruned boundary advances in fixed blocks, so the outgoing prompt
  prefix stays byte-identical between turns and provider prompt caches keep
  working,
- short sessions are left untouched, and the newest messages are never rewritten.

It works on a request-local copy, so the session history itself is not
permanently rewritten. The bundled config also caps native `tool_output` and
compacts at ~80% of the 200k window while keeping 16k recent tokens.

This does not change the configured model context or output limits (200,000 and
64,000 tokens), nor does it change the proxy's usage records: those continue to
show the actual tokens Bob reports for each request.

| Variable | Default | Meaning |
|---|---:|---|
| `BOB_PRUNE_KEEP_MESSAGES` | `12` | Trailing messages kept in the "recent" tier |
| `BOB_PRUNE_PROTECT_LAST` | `2` | Newest messages left completely untouched |
| `BOB_PRUNE_TOOL_CHARS` | `30000` | Inline cap for recent tool results |
| `BOB_PRUNE_OLD_TOOL_CHARS` | `4000` | Inline cap for older tool results |
| `BOB_PRUNE_PREVIEW_CHARS` | `1200` | Preview kept in an offload stub |
| `BOB_PRUNE_MIN_CHARS` | `80000` | Do nothing below this request size |
| `BOB_PRUNE_QUANTUM` | `16` | Messages between boundary moves (cache stability) |
| `BOB_PRUNE_DEDUPE` | `1` | Replace identical tool results with a reference |
| `BOB_PRUNE_STRIP_ANSI` | `1` | Strip terminal escape codes |
| `BOB_PRUNE_STORE` | `~/.local/state/bob-proxy/context` | Where full output is stored |
| `BOB_PRUNE_STORE_DAYS` | `14` | Delete offloaded output older than this |
| `BOB_PRUNE_RECALL_TOOL` | `1` | Register the `context_recall` tool |
| `BOB_PRUNE_DROP_REASONING` | `0` | Drop reasoning from older assistant messages |
| `BOB_PRUNE_DROP_MEDIA` | `0` | Offload older attachments to the store |
| `BOB_PRUNE_DEBUG` | `0` | Log content-size changes per request |
| `BOB_PRUNE_PROVIDER` | `bob` | Provider ID the plugin applies to |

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

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `BOB_API_KEY is not set` | export it before `npm start` |
| `profile 403` | API key is not a Bob key, or the account has no instance |
| `model/info 403` | instance/team headers were not resolved; check the startup log |
| Provider shows no models | `BOB_PROXY_KEY` is not exported, or the base URL/port is wrong |
| 401 from OpenCode | OpenCode's bearer must match `BOB_PROXY_KEY` when that variable is set |

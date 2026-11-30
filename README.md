# bob-opencode-bridge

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
cd bob-opencode-bridge
./install.sh
```

The installer prepares everything in one pass:

- verifies `opencode` is on PATH,
- pre-installs/checks the bundled MCP servers (`context7`, `deepwiki`, `sequential-thinking`),
- installs `config/opencode.providers.jsonc` as `~/.config/opencode/opencode.jsonc`,
  merging it with any existing config and backing that config up first,
- installs the remote SSH plugin (`plugins/remote.ts`) to `~/.config/opencode/plugins/`,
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
cd bob-opencode-bridge
export BOB_API_KEY="..."        # same key Bob Shell uses
export BOB_BRIDGE_KEY="local"   # any value; OpenCode sends it as a dummy bearer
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
`~/.local/state/bob-opencode-bridge/usage.jsonl`, keyed by the
`x-opencode-session-id` header OpenCode sends, with Bob's token counts and credits.
The CLI reads that file directly, so it works while the proxy is stopped.

```
usage     /Users/you/.local/state/bob-opencode-bridge/usage.jsonl
34 requests · 3 sessions · 128,442 tokens · $0.256884

SESSION                        MODEL    REQ   INPUT  CACHE-R  CACHE-W  OUTPUT   CREDITS  LAST
ses_deedf401bffekyGk05FrdzX5ed premium     3       3     4210     6739      91 $0.013800  11/25 11:01
ses_def9b1021ffexQwErTyUiOpAs premium     8      22    51200    30716     840 $0.165556  11/25 10:52
```

Use `npm run usage ses_…` to see every request in one session.

## Reducing token usage

Chat-completions is stateless: every model call re-sends the system prompt, the
tool schemas, and the entire message history. In an agent loop that means the
same growing prompt is billed on every step, so a long session costs far more
than its final context size suggests. Prompt caching does not change that —
Bob charges cached input at the same rate, and the token count is unchanged.

The bridge ships two mitigations:

**1. Compact earlier and cap tool output** (in `opencode.providers.jsonc`):

```jsonc
"compaction": {
  "auto": true,
  "background": false,       // don't pay for summaries that may never be used
  "keep": { "tokens": 10000 },
  "buffer": "75%"            // compact at ~50k on a 200k window, not ~170k
},
"tool_output": {
  "max_lines": 500,          // default is 2000
  "max_bytes": 20000         // default is 51200
}
```

**2. Prune each outgoing request** (`plugins/prune-context.ts`). This plugin
registers OpenCode's `session.hook("context")`, which runs immediately before
every model call. It rewrites only the outgoing request, never the stored
session:

- tool results older than the last 10 messages are replaced with a short stub,
- old reasoning parts are dropped,
- old images/attachments are replaced with a text note,
- every tool result is capped at 30k chars.

It applies only to the `bob` provider. Tune it with environment variables on
the OpenCode server:

| Variable | Default | Meaning |
|---|---|---|
| `BOB_PRUNE_KEEP_MESSAGES` | `10` | Trailing messages kept intact |
| `BOB_PRUNE_OLD_TOOL_CHARS` | `2000` | Max chars for older tool results |
| `BOB_PRUNE_TOOL_CHARS` | `30000` | Max chars for any tool result |
| `BOB_PRUNE_DROP_REASONING` | `1` | Drop old reasoning parts |
| `BOB_PRUNE_DROP_MEDIA` | `1` | Replace old attachments with text |
| `BOB_PRUNE_DEBUG` | `0` | Log per-request savings to stderr |

Other ways to keep requests small:

- remove MCP servers you do not use (their tool schemas are in every request),
- use subagents for file-heavy exploration; only the summary returns to the
  parent session,
- use `execute` (Code Mode) to combine tool calls and keep intermediate
  results out of the transcript,
- start a new session per task, or compact manually before a large task.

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
| `BOB_BRIDGE_PORT` | `8787` | loopback port |
| `BOB_BRIDGE_HOST` | `127.0.0.1` | keep loopback |
| `BOB_BRIDGE_KEY` | *(empty)* | if set, require `Authorization: Bearer <key>` |
| `BOB_USAGE_DIR` | `~/.local/state/bob-opencode-bridge` | where `usage.jsonl` is written |

If you use a different region, set `BOB_GATEWAY_URL`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `BOB_API_KEY is not set` | export it before `npm start` |
| `profile 403` | API key is not a Bob key, or the account has no instance |
| `model/info 403` | instance/team headers were not resolved; check the startup log |
| Provider shows no models | `BOB_BRIDGE_KEY` is not exported, or the base URL/port is wrong |
| 401 from OpenCode | OpenCode's bearer must match `BOB_BRIDGE_KEY` when that variable is set |

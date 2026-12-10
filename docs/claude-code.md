# Claude Code with bob-proxy

Use IBM Bob as the model behind Claude Code, with the same supporting features
the bob-proxy OpenCode setup provides — except DCP, which has no Claude Code
equivalent.

```
Claude Code  ──Anthropic /v1/messages──►  bob-serve  ──OpenAI /v1/chat/completions──►  Bob
(tools,                                     (127.0.0.1)                                (as an
 permissions,                                                                           OpenAI model)
 file edits)
```

Claude Code keeps its entire agent loop: system prompt, tools, permissions, file
reads, edits, shell, subagents, skills. `bob-serve` translates the Anthropic
Messages API to Bob's OpenAI API and back, including streaming and tool calls.
The same proxy process still serves OpenCode on `/v1/chat/completions`.

## What you get

| OpenCode feature | Claude Code equivalent | Installed by |
|---|---|---|
| Bob as the model | `/v1/messages` ↔ `/v1/chat/completions` translation | bob-serve |
| `context7`, `deepwiki`, `sequential-thinking` MCP servers | user-scope `mcpServers` in `~/.claude.json` | `install-claude.sh` |
| Permission rules and starting mode | `permissions.defaultMode` + `permissions.allow/ask/deny` in `~/.claude/settings.json` | `install-claude.sh` |
| Remote SSH plugin + agent | `bob-remote-ssh` MCP server + `PreToolUse` / `UserPromptSubmit` hooks | `install-claude.sh` |
| Token usage and credits | same `~/.local/state/bob-proxy/usage.jsonl` | bob-serve |
| lean-ctx context gateway | lean-ctx MCP server, rules, and `ctx_*` tools (recommended) | `install-claude.sh` |
| DCP context pruning | **not available** (excluded) | — |

## Requirements

| Item | Value |
|---|---|
| Node | >= 20 |
| Claude Code | `claude --version` (tested with 2.1.337) |
| `BOB_API_KEY` | already used by Bob Shell (`bob_prod_…`) |

## Install

```bash
cd /path/to/bob-proxy
./install-claude.sh
# or, once the CLI is linked: bob-proxy install claude
```

What it writes:

| Path | Contents |
|---|---|
| `~/.claude/settings.json` | `env` (endpoint, token, model aliases, context window), permissions, hooks |
| `~/.claude.json` | user-scope MCP servers: `context7`, `deepwiki`, `sequential-thinking`, `bob-remote-ssh` |
| `~/.claude/bob-proxy/` | the remote-SSH MCP server and its hooks |

Existing files are backed up as `*.bak-bob-<timestamp>` before merging. The
installer only manages the keys it owns; other providers, agents, hooks, MCP
servers, and permissions are preserved.

It also asks whether to install [lean-ctx](https://github.com/yvgude/lean-ctx)
(recommended, defaults to yes). The binary goes to `~/.local/bin`; the
`lean-ctx init --agent claude` step adds its MCP server, hooks, and rules to the
Claude Code config so the `ctx_*` tools are available in Claude Code too.

### Flags

| Flag | Meaning |
|---|---|
| `--force` | Replace the managed `env` / `permissions` / `hooks` keys instead of merging |
| `--dry-run` | Show what would be written, change nothing |
| `--skip-mcp` | Do not add `context7`, `deepwiki`, or `sequential-thinking` |
| `--lean-ctx` | Install lean-ctx without asking (recommended) |
| `--no-lean-ctx` | Do not install lean-ctx |
| `--help` | Show usage |

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code keeps `settings.json` |
| `BOB_PROXY_URL` | `http://127.0.0.1:8787` | Proxy address Claude Code calls |
| `BOB_PROXY_KEY` | `local` | Bearer token Claude Code sends |
| `BOB_ANTHROPIC_MODEL` | `claude-sonnet-4-6` | Model name Claude Code sees |
| `BOB_PROXY_MODEL` | `premium` | Bob model id the proxy targets |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` | Starting permission mode written to `permissions.defaultMode` |
| `BOB_STATE_DIR` | `~/.local/state/bob-proxy` | Remote-SSH state file |

```bash
# Example: a different port and a specific Bob model
BOB_PROXY_URL=http://127.0.0.1:9000 ./install-claude.sh
```

## Run

Start the proxy (it must be running before Claude Code sends a request):

```bash
cd /path/to/bob-proxy
npm link                        # once: creates the `bob-proxy` command
export BOB_API_KEY="..."        # same key Bob Shell uses
export BOB_PROXY_KEY="local"    # must match ANTHROPIC_AUTH_TOKEN
bob-proxy start
```

Use `bob-proxy status` to confirm it is up, `bob-proxy logs -f` to follow the log,
and `bob-proxy stop` to shut it down.

Then use Claude Code normally:

```bash
claude
# or non-interactive
claude -p "explain this repo"
```

The installer already put the endpoint and token in `~/.claude/settings.json`, so
no shell exports are needed for Claude Code. **Restart any session that was
already open** so it reloads `settings.json`.

### Verify

```bash
bob-proxy check        # tests /v1/messages text, tool_use, and streaming
claude mcp list        # context7, deepwiki, sequential-thinking, bob-remote-ssh
```

Inside Claude Code, `/status` shows the active base URL and credential source,
and `/mcp` lists the connected servers.

## Permission mode

Claude Code v2.1.283+ starts interactive sessions in **auto mode**, where a
server-side classifier reviews each action. With `ANTHROPIC_BASE_URL` pointing at
a gateway, that review rides along in the model request (the `anthropic-beta`
header plus a `safeguards` body field) and the verdicts return in
`safeguard_results`. `bob-serve` translates the request to Bob's OpenAI endpoint,
so the review field is dropped and Bob cannot return verdicts. Claude Code then
needs your approval for every action it would have checked:

```text
Auto mode can't check actions in this session
```

The classifier is an Anthropic model, so passing the fields through would not
help a Bob-backed proxy. The installer sets a starting mode without a classifier
instead:

```json
{
  "permissions": {
    "defaultMode": "acceptEdits"
  }
}
```

Sessions start in accept edits mode: file edits and `mkdir`, `touch`, `rm`,
`rmdir`, `mv`, `cp`, and `sed` inside the working directories run without prompts
or a safety check. Review changes with `git diff` rather than per-action prompts.

- Your own `permissions.defaultMode` is left alone; `--force` replaces it.
- Another starting mode: `CLAUDE_PERMISSION_MODE=default ./install-claude.sh`
  (manual mode, config value `default`).
- `CLAUDE_CODE_AUTO_MODE_SERVER=0` makes Claude Code use its own classifier
  requests through the proxy, but Bob does not reliably produce the verdicts.

Auto mode works only without the proxy: unset `ANTHROPIC_BASE_URL` and sign in to
Anthropic directly.

## Model mapping

Claude Code sends model names such as `claude-sonnet-4-6` and expects to know
their context window. The installer therefore sets:

```json
{
  "env": {
    "ANTHROPIC_MODEL": "claude-sonnet-4-6",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-sonnet-4-6",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-4-6",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-sonnet-4-6",
    "ANTHROPIC_SMALL_FAST_MODEL": "claude-sonnet-4-6",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "200000"
  }
}
```

`bob-serve` maps that name to a real Bob model: `BOB_PROXY_MODEL` if it is one of
Bob's ids, otherwise the first id Bob reports (normally `premium`). Pinning all
Claude aliases to the same name keeps background tasks (titles, summaries) on
Bob too.

- Change the Claude-facing name: `BOB_ANTHROPIC_MODEL=claude-opus-4-8 ./install-claude.sh`
- Change the Bob model: start the proxy with `BOB_PROXY_MODEL=premium`.

## Remote SSH

The installer ports the OpenCode remote plugin faithfully:

| Component | Behaviour |
|---|---|
| `bob-remote-ssh` MCP tool `ssh_connect` | Opens an SSH ControlMaster connection to a host from `~/.ssh/config` |
| `bob-remote-ssh` MCP tool `ssh_disconnect` | Closes it and returns to local execution |
| `PreToolUse` hook on `Bash` | While connected, wraps every command in `ssh -S …` |
| `PreToolUse` hook on `Read|Write|Edit|MultiEdit|Glob|Grep` | While connected, denies local file tools |
| `UserPromptSubmit` hook | Injects the active remote context into each prompt |

The connection state lives in
`~/.local/state/bob-proxy/remote-ssh.json`, so it survives across the separate
hook processes Claude Code spawns.

Example conversation:

```
ssh my-aix-host
list the files in /tmp and show the newest log
disconnect
```

Once connected, use shell commands (`cat`, `rg`, `sed`, `git`, …) for remote
files; the local file tools are intentionally denied.

## Usage and cost

The proxy records one line per model call with Bob's token counts and credits:

```bash
bob-proxy usage
bob-proxy usage --json
curl -s localhost:8787/usage
```

Claude Code sends a session id on each request, so Claude sessions are grouped
like OpenCode sessions in the usage table. Bob bills a flat **$2.00 per million
tokens**, input and output alike.

## How the translation works

`src/anthropic.mjs` converts between the two APIs without touching prompts
semantically:

- `system` (string or blocks) → a single system message,
- `messages[].content` blocks → user/assistant text, images, `tool_use` and
  `tool_result`,
- Anthropic `tools[].input_schema` → OpenAI `function.parameters`,
- `tool_choice` (`auto` / `any` / `tool` / `none`) → OpenAI equivalents,
- `stop_sequences` → `stop`, `max_tokens`, `temperature`, `top_p` passed through,
- `cache_control`, `thinking`, and other Anthropic-only fields are dropped,
- responses map `finish_reason` → `stop_reason` and `tool_calls` → `tool_use`,
- streaming chunks become Anthropic SSE (`message_start`, `content_block_*`,
  `message_delta`, `message_stop`) with periodic `ping` keep-alives.

Token counting (`/v1/messages/count_tokens`) is estimated from character count;
Claude Code treats it as optional and falls back gracefully.

## Limitations

- **No DCP.** Claude Code has no dynamic-context-pruning plugin, so long sessions
  use Claude Code's own auto-compaction instead.
- **Bob is not a Claude model.** Claude Code sends a large system prompt and
  a dozen tool schemas; Bob supports tool calling, but agentic quality and
  latency will differ from Anthropic models.
- **Prompt caching is not honored.** Anthropic `cache_control` markers are
  stripped; Bob bills cached and uncached tokens at the same rate.
- **Remote Control is disabled.** Anthropic disables it whenever
  `ANTHROPIC_BASE_URL` points somewhere other than `api.anthropic.com`.
- **`ANTHROPIC_API_KEY` wins.** If it is exported in your shell, it overrides
  `ANTHROPIC_AUTH_TOKEN`. The installer writes `ANTHROPIC_API_KEY=""` to cancel
  that, but `unset ANTHROPIC_API_KEY` is still the safest.
- **The proxy must be running.** Claude Code shows a connection error otherwise.

## Uninstall

```bash
# Restore the most recent settings backup
ls ~/.claude/settings.json.bak-bob-*
cp ~/.claude/settings.json.bak-bob-<timestamp> ~/.claude/settings.json

# Remove the runtime and state
rm -rf ~/.claude/bob-proxy
rm -f ~/.local/state/bob-proxy/remote-ssh.json

# Remove the MCP entries from ~/.claude.json
# (context7, deepwiki, sequential-thinking, bob-remote-ssh)
```

Then restart Claude Code. Bob disappears as the model; your own configuration is
back in place.

## Notes

- The hooks and the MCP server command use the Node path present at install
  time. Re-run `./install-claude.sh` after switching Node versions (nvm, Homebrew
  upgrade) so those commands keep pointing at a real binary. Re-running is safe;
  it is idempotent and backs up before writing.

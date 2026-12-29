# Pi coding agent with bob-proxy

Use IBM Bob as the model behind [Pi](https://pi.dev), with the same supporting
features the bob-proxy OpenCode and Claude Code setups provide.

```
Pi  ──OpenAI /v1/chat/completions──►  bob-serve  ──OpenAI /v1/chat/completions──►  Bob
(tools,                                (127.0.0.1)                                (as an
 file edits,                                                                        OpenAI model)
 shell)
```

Pi keeps its entire agent loop: system prompt, tools, file reads, edits, shell,
extensions, and MCP servers. `bob-serve` already exposes an OpenAI-compatible
`/v1/chat/completions` endpoint, so Pi talks to it directly using its
`openai-completions` API. The same proxy process still serves OpenCode on
`/v1/chat/completions` and Claude Code on `/v1/messages`.

## What you get

| OpenCode feature | Pi equivalent | Installed by |
|---|---|---|
| Bob as the model | `bob` provider in `~/.pi/agent/models.json` (`bob/premium`) | `install-pi.sh` |
| `context7`, `deepwiki`, `sequential-thinking` MCP servers | user-level `mcpServers` in `~/.pi/agent/mcp.json` | `install-pi.sh` |
| Remote SSH plugin + agent | `bob-remote-ssh` MCP server + `/v1/chat/completions` | `install-pi.sh` |
| Token usage and credits | same `~/.local/state/bob-proxy/usage.jsonl` | bob-serve |
| lean-ctx context gateway | lean-ctx MCP server, rules, and `ctx_*` tools (recommended) | `install-pi.sh` |
| DCP context pruning | **not available** (Pi ships its own compaction) | — |

## Requirements

| Item | Value |
|---|---|
| Node | >= 20 |
| Pi | `pi --version` (tested with 1.12.0) |
| `BOB_API_KEY` | already used by Bob Shell (`bob_prod_…`) |

## Install

```bash
cd /path/to/bob-proxy
./install-pi.sh
# or, once the CLI is linked: bob-proxy install pi
```

What it writes:

| Path | Contents |
|---|---|
| `~/.pi/agent/models.json` | `bob` provider (`openai-completions`), `bob/premium` model, Bob limits |
| `~/.pi/agent/settings.json` | `defaultProvider: "bob"` and `defaultModel: "premium"` when unset |
| `~/.pi/agent/mcp.json` | MCP servers: `context7`, `deepwiki`, `sequential-thinking`, `bob-remote-ssh` |
| `~/.pi/agent/bob-proxy/` | the remote-SSH MCP server and its state helper |
| `~/.pi/agent/extensions/bob-remote-ssh.ts` | Pi extension that intercepts tool calls for remote SSH |

Existing files are backed up as `*.bak-bob-<timestamp>` before merging. The
installer only manages the keys it owns; other providers, settings, and MCP
servers are preserved. If `defaultProvider` or `defaultModel` is already set,
it is kept unless you pass `--force`.

It also asks whether to install [lean-ctx](https://github.com/yvgude/lean-ctx)
(recommended, defaults to yes). The binary goes to `~/.local/bin`; the
`lean-ctx init --agent pi` step adds its MCP server, rules, and `ctx_*` tools to
the Pi configuration.

### Flags

| Flag | Meaning |
|---|---|
| `--force` | Replace managed defaults/keys instead of preserving them |
| `--dry-run` | Show what would be written, change nothing |
| `--skip-mcp` | Do not add `context7`, `deepwiki`, or `sequential-thinking` |
| `--lean-ctx` | Install lean-ctx without asking (recommended) |
| `--no-lean-ctx` | Do not install lean-ctx |
| `--help` | Show usage |

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi agent directory (models, settings, MCP, auth) |
| `BOB_PROXY_URL` | `http://127.0.0.1:8787` | Proxy address Pi calls |
| `BOB_PROXY_KEY` | `local` | Bearer token written as the provider `apiKey` |
| `BOB_PROXY_MODEL` | `premium` | Bob model id Pi sees as `bob/premium` |
| `BOB_PI_MODEL_NAME` | `Bob Premium` | Display name for the model |
| `BOB_STATE_DIR` | `~/.local/state/bob-proxy` | Remote-SSH state file |

```bash
# Example: a different port and a specific Bob model
BOB_PROXY_URL=http://127.0.0.1:9000 BOB_PROXY_MODEL=premium ./install-pi.sh
```

## Run

Start the proxy (it must be running before Pi sends a request):

```bash
cd /path/to/bob-proxy
npm link                        # once: creates the `bob-proxy` command
export BOB_API_KEY="..."        # same key Bob Shell uses
export BOB_PROXY_KEY="local"    # must match the apiKey in models.json
bob-proxy start
```

Use `bob-proxy status` to confirm it is up, `bob-proxy logs -f` to follow the
log, and `bob-proxy stop` to shut it down.

Then use Pi normally:

```bash
pi
# or non-interactive
pi -p "explain this repo"
```

The installer sets `defaultProvider`/`defaultModel` when unset, so new sessions
start on `bob/premium`. Switch models inside Pi with `/model`, or select it on
the command line:

```bash
pi --list-models                # includes bob/premium
pi --model bob/premium "explain this repo"
```

**Restart any Pi session that was already open** so it reloads `models.json`,
`mcp.json`, and `settings.json`.

### Verify

```bash
bob-proxy check                 # text completion, tool call, streaming
pi --list-models                # bob/premium is listed
```

Inside Pi, `/model` lists the Bob model and `/mcp` shows the configured MCP
servers.

## Model routing

Pi sends `premium` (or the configured `BOB_PROXY_MODEL`) as the model id; the
proxy maps any model id Bob does not recognize to `BOB_PROXY_MODEL` or the first
model Bob reports. The generated provider disables OpenAI-only request fields
that Bob rejects (`store`, developer role, `reasoning_effort`, `prompt_cache_key`,
strict tool schemas) and uses `max_tokens` for the output limit.

Pi sends session affinity headers (`x-client-request-id`, `x-session-affinity`,
`session_id`) plus `x-bob-client: pi`, so `bob-proxy usage` records each Pi
session separately and labels it as Pi.

## Remote SSH

The installer registers the same `bob-remote-ssh` MCP server used by the Claude
Code setup, plus a Pi extension that intercepts tool calls to wrap shell commands
and block local file tools while connected.

Inside Pi, call `ssh_connect` with a host from `~/.ssh/config`, then
use the normal shell tools against the remote host; call `ssh_disconnect` to
return to local execution. The MCP server command uses the Node binary present
at install time, so re-run `./install-pi.sh` after switching Node versions.

**How it works:**

1. `ssh_connect` tool (MCP server) opens an SSH ControlMaster connection and saves state to `~/.local/state/bob-proxy/remote-ssh.json`
2. Pi extension reads the state file before each tool call
3. Shell tools (`bash`, `ctx_shell`, `shell`) are automatically wrapped with `ssh -S <controlPath> <host> <command>` (including when routed through lean-ctx)
4. Local file tools (`read`, `write`, `edit`, `grep`, `find`, `ls` and lean-ctx `ctx_*` equivalents) are blocked with helpful error messages
5. Remote context is injected into the system prompt so the LLM knows it's in remote mode

## Notes

- Re-running the installer is safe: it is idempotent and backs up before
  writing.
- DCP is not installed for Pi. Pi's built-in compaction manages long sessions.
- To remove the Pi wiring, restore the backed-up `*.bak-bob-*` files and delete
  `~/.pi/agent/bob-proxy/`.

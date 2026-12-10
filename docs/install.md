# bob-proxy — Installation & Enablement

Once you have OpenCode installed, run the one-shot installer from the repo root:

```bash
cd /path/to/bob-proxy
./install.sh
```

That single command prepares everything described below. It is safe to re-run.

## What the installer does

| Step | Result |
|---|---|
| Checks `opencode` | Warns if OpenCode is not on `PATH` |
| Prepares MCP servers | Probes `context7` and `deepwiki`, pre-installs `sequential-thinking` |
| Installs config | Writes/merges `~/.config/opencode/opencode.jsonc` |
| Installs plugins | Copies `plugins/remote.ts` to `~/.config/opencode/plugins/` and adds pinned `@tarquinen/opencode-dcp` to the OpenCode `plugins` list |
| Installs pruning config | Copies the tuned `config/dcp.jsonc` to `~/.config/opencode/dcp.jsonc` |
| Removes legacy plugin | Backs up and removes `~/.config/opencode/plugins/prune-context.ts` if present |
| Installs agent | Copies `config/agent/remote.md` to `~/.config/opencode/agent/` |
| Installs lean-ctx | *(recommended)* offers to install lean-ctx and configure its MCP server and rules for OpenCode |

Existing config is backed up to `opencode.jsonc.bak-bob-<timestamp>` before it is
merged. Keys the installer manages (the `bob` provider, the bundled MCP servers,
and the DCP plugin entry) are updated; unrelated settings such as other
providers, agents, MCP servers, and plugins are preserved. Permissions and
plugins are unioned.

### Installer options

| Flag | Meaning |
|---|---|
| `--force` | Replace `opencode.jsonc` with the template instead of merging |
| `--dry-run` | Print the actions without writing anything |
| `--skip-mcp` | Do not pre-install or probe MCP servers |
| `--lean-ctx` | Install lean-ctx without asking (recommended) |
| `--no-lean-ctx` | Do not install lean-ctx |
| `--help` | Show usage |

Set `OPENCODE_CONFIG_DIR` to target a different config directory:

```bash
OPENCODE_CONFIG_DIR="$HOME/.config/opencode-test" ./install.sh
```

### lean-ctx (recommended)

The installer asks whether to install [lean-ctx](https://github.com/yvgude/lean-ctx),
a local context gateway. The prompt defaults to **yes**; answer `n` or pass
`--no-lean-ctx` to skip it. Non-interactive runs install it (the recommended
default) unless `--no-lean-ctx` is given. It
installs the lean-ctx binary with the upstream installer (SHA-256 verified to
`~/.local/bin`; the upstream script also adds lean-ctx's shell aliases) and runs
`lean-ctx init --agent opencode`, which adds the MCP server, rules, and the
lean-ctx skill. lean-ctx compresses tool output and adds the `ctx_*` tools for
ranked file selection, search, and cached reads.

Re-running the installer keeps an existing lean-ctx install and re-applies its
OpenCode wiring. To remove it later, delete the `lean-ctx` entry from
`~/.config/opencode/opencode.jsonc` and the binary at `~/.local/bin/lean-ctx`.

## 1. Start the proxy

The installer configures OpenCode; the proxy still has to run. The `bob-proxy`
CLI starts it in the background and returns to your shell:

```bash
cd /path/to/bob-proxy
npm link                          # once: creates the `bob-proxy` command
export BOB_API_KEY="..."          # your existing Bob API key (same as bob shell uses)
export BOB_PROXY_KEY="local"      # any value; OpenCode sends it as a dummy bearer
bob-proxy start
```

Without `npm link`, use `node bob-proxy.mjs start` or run `npm start` in the
foreground. `bob-proxy status` shows whether it is running and
`bob-proxy logs -f` follows its log.

You should see:

```
starting bob-proxy on http://127.0.0.1:8787 (pid 12345)
bob-proxy is running on http://127.0.0.1:8787
log:   /Users/you/.local/state/bob-proxy/bob-proxy.log
```

The proxy must be running before OpenCode can use `bob/premium`.

## 2. Select the model

```bash
# CLI
opencode run -m bob/premium "explain this repo"

# Or set as default (optional)
# Add near the top of ~/.config/opencode/opencode.jsonc:
# "model": "bob/premium",

# TUI
opencode                          # then type /models → Bob Premium
```

OpenCode watches its config and reloads it automatically. If it was already
running, `/reload` is enough; no restart is required.

## 3. Verify

```bash
opencode models | grep bob     # bob/premium
bob-proxy check                # health, models, completion, tool call
```

Expected: `health`, `models`, `text completion`, `tool call` all `ok`.

## 4. MCP servers

The installed config includes three servers under `mcp.servers`:

| Server | Type | Source |
|---|---|---|
| `context7` | remote | `https://mcp.context7.com/mcp` |
| `deepwiki` | remote | `https://mcp.deepwiki.com/mcp` |
| `sequential-thinking` | local | `npx -y @modelcontextprotocol/server-sequential-thinking` |

The installer probes the remote endpoints and pre-populates the npm cache for
the local server, so the first OpenCode start does not wait on a download.

Check them from OpenCode:

```bash
opencode mcp list
```

Remote servers use OAuth by default. If one needs sign-in, run `/mcps` inside
OpenCode and select it.

## 5. Remote SSH plugin

The installer copies `plugins/remote.ts` and `config/agent/remote.md`. The plugin
adds:

| Tool | Behaviour |
|---|---|
| `ssh_connect` | Opens an SSH ControlMaster connection to a host from `~/.ssh/config` |
| `ssh_disconnect` | Closes it and returns to local execution |

While connected, `bash`/`shell` commands are automatically wrapped and run on
the remote host. Local file tools (`read`, `write`, `edit`, `patch`, `glob`,
`grep`) are disabled so edits go through remote shell commands instead.

The agent maps the phrases `ssh <host>` and `local` to those tools.

## 6. Token usage tracking

The proxy records per-request token usage and Bob credits to:
`~/.local/state/bob-proxy/usage.jsonl`

| Command | What you see |
|---|---|
| `bob-proxy usage` | All sessions, totals table |
| `bob-proxy usage ses_...` | One session, request-by-request |
| `opencode stats --days 1 --models --cost --json` | Real cost for `bob/premium` |
| `opencode session export <id>` | OpenCode's native session export (tokens + cost) |

### Reducing repeated context

The installer adds the pinned `@tarquinen/opencode-dcp` plugin to the OpenCode
`plugins` list and installs `config/dcp.jsonc` as
`~/.config/opencode/dcp.jsonc`. DCP replaces stale, closed conversation content
with technical summaries on the request sent to the model, deduplicates repeated
tool calls, and prunes inputs from old errored calls. It does not permanently
rewrite the session or change the configured model limits (200,000 context /
64,000 output tokens). It applies to every model, not only Bob.

The shipped config only starts suggesting compression at 50% of the model
window and pushes harder at 80%, protects user messages and recent turns, and
disables auto-update. For Bob that is roughly 100,000 and 160,000 tokens, so
short and medium sessions keep their full fidelity. The usage tracker continues
to report the actual tokens returned by Bob for each request.

Tune `~/.config/opencode/dcp.jsonc` directly; re-running the installer backs up
and replaces that file. Defaults and behavior are documented in the README and
in the [DCP repository](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning).

## 7. Stop the proxy

```bash
lsof -ti :8787 | xargs kill
# or press Ctrl+C in the proxy terminal
```

No plugin or launch agent is auto-started — the proxy is independent.

## 8. Remove the Bob provider (optional)

Restore the backup made by the installer:

```bash
ls ~/.config/opencode/opencode.jsonc.bak-bob-*
cp ~/.config/opencode/opencode.jsonc.bak-bob-<timestamp> ~/.config/opencode/opencode.jsonc
opencode service restart
```

Then the `bob/premium` model disappears from `/models`. To remove the remote
plugin, delete `~/.config/opencode/plugins/remote.ts` and
`~/.config/opencode/agent/remote.md`.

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
| Installs plugins | Copies `plugins/remote.ts` and `plugins/prune-context.ts` to `~/.config/opencode/plugins/` |
| Installs agent | Copies `config/agent/remote.md` to `~/.config/opencode/agent/` |

Existing config is backed up to `opencode.jsonc.bak-bob-<timestamp>` before it is
merged. Keys the installer manages (the `bob` provider and the bundled MCP
servers) are updated; unrelated settings such as other providers, agents, and
MCP servers are preserved. Permissions are unioned.

### Installer options

| Flag | Meaning |
|---|---|
| `--force` | Replace `opencode.jsonc` with the template instead of merging |
| `--dry-run` | Print the actions without writing anything |
| `--skip-mcp` | Do not pre-install or probe MCP servers |
| `--help` | Show usage |

Set `OPENCODE_CONFIG_DIR` to target a different config directory:

```bash
OPENCODE_CONFIG_DIR="$HOME/.config/opencode-test" ./install.sh
```

## 1. Start the proxy

The installer configures OpenCode; the proxy still has to run.

```bash
cd /path/to/bob-proxy
export BOB_API_KEY="..."         # your existing Bob API key (same as bob shell uses)
export BOB_PROXY_KEY="local"     # any value; OpenCode sends it as a dummy bearer
npm start
```

You should see:

```
[bob] profile IBM Internal (37f54b01-2dec-4737-bf93-c094a5f95e7c) team=019ddffb-8c71-79f6-bd0a-feb1a597b638
[bob] listening on http://127.0.0.1:8787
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
npm run smoke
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
| `npm run usage` | All sessions, totals table |
| `npm run usage ses_...` | One session, request-by-request |
| `opencode stats --days 1 --models --cost --json` | Real cost for `bob/premium` |
| `opencode session export <id>` | OpenCode's native session export (tokens + cost) |

### Reducing repeated context

The installer also installs `plugins/prune-context.ts`. For Bob requests it
offloads oversized tool results to `~/.local/state/bob-proxy/context/` and
leaves a short preview plus a `context_recall` key, so the full output stays
recoverable. It also deduplicates identical results, strips terminal escape
codes, and moves the prune boundary in blocks so the prompt prefix stays stable
for provider caching. The newest messages and short sessions are left untouched.

It works on a request-local copy, so it does not permanently rewrite the session
or change the configured model limits (200,000 context / 64,000 output tokens).
The usage tracker continues to report the actual tokens returned by Bob for each
request.

The plugin can be tuned with `BOB_PRUNE_KEEP_MESSAGES`,
`BOB_PRUNE_PROTECT_LAST`, `BOB_PRUNE_OLD_TOOL_CHARS`, `BOB_PRUNE_TOOL_CHARS`,
`BOB_PRUNE_PREVIEW_CHARS`, `BOB_PRUNE_MIN_CHARS`, `BOB_PRUNE_QUANTUM`,
`BOB_PRUNE_DEDUPE`, `BOB_PRUNE_STRIP_ANSI`, `BOB_PRUNE_STORE`,
`BOB_PRUNE_STORE_DAYS`, `BOB_PRUNE_RECALL_TOOL`, `BOB_PRUNE_DROP_REASONING`,
`BOB_PRUNE_DROP_MEDIA`, `BOB_PRUNE_DEBUG`, and `BOB_PRUNE_PROVIDER`. Defaults and
behavior are documented in the README.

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

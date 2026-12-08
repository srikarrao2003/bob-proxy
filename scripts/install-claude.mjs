#!/usr/bin/env node
/**
 * One-shot installer for the bob-proxy Claude Code setup.
 *
 * It configures Claude Code to talk to bob-serve's Anthropic endpoint and ports
 * the OpenCode feature set:
 *   - Bob as the model (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN),
 *   - the bundled MCP servers (context7, deepwiki, sequential-thinking),
 *   - the base permission rules,
 *   - the remote SSH workflow (MCP tools + PreToolUse/UserPromptSubmit hooks),
 *   - offers to install lean-ctx (recommended), a local context gateway.
 *
 * DCP has no Claude Code equivalent and is intentionally not installed.
 *
 * Usage:
 *   ./install-claude.sh                 # merge with existing config, back it up
 *   ./install-claude.sh --force         # replace managed keys instead of merging
 *   ./install-claude.sh --dry-run       # show what would happen
 *   ./install-claude.sh --skip-mcp      # do not add the shared MCP servers
 *   ./install-claude.sh --lean-ctx      # install lean-ctx without asking (recommended)
 *   ./install-claude.sh --no-lean-ctx   # do not install lean-ctx
 *
 * Environment:
 *   CLAUDE_CONFIG_DIR                   override ~/.claude
 *   BOB_PROXY_URL                       default http://127.0.0.1:8787
 *   BOB_PROXY_KEY                       default "local"
 *   BOB_ANTHROPIC_MODEL                 default "claude-sonnet-4-6"
 *   BOB_PROXY_MODEL                     default "premium"
 *   CLAUDE_PERMISSION_MODE              default "acceptEdits"
 *   BOB_STATE_DIR                       default ~/.local/state/bob-proxy
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { chooseLeanCtx, installLeanCtx } from "./lean-ctx.mjs"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude")
const SETTINGS = path.join(CLAUDE_DIR, "settings.json")
// With CLAUDE_CONFIG_DIR set, Claude Code reads .claude.json from inside it.
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR
  ? path.join(CLAUDE_DIR, ".claude.json")
  : path.join(os.homedir(), ".claude.json")
const RUNTIME_SRC = path.join(REPO, "claude")
const RUNTIME_DEST = path.join(CLAUDE_DIR, "bob-proxy")
const STATE_DIR =
  process.env.BOB_STATE_DIR ?? path.join(os.homedir(), ".local", "state", "bob-proxy")

const BASE_URL = (process.env.BOB_PROXY_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "")
const LOCAL_KEY = process.env.BOB_PROXY_KEY ?? "local"
// The name Claude Code sees. A recognized Claude id avoids its unknown-model
// warning; bob-serve maps it to the real Bob model.
const CLAUDE_MODEL = process.env.BOB_ANTHROPIC_MODEL ?? "claude-sonnet-4-6"
const BOB_MODEL = process.env.BOB_PROXY_MODEL ?? "premium"
// Auto mode's classifier runs server-side at Anthropic and a Bob-backed proxy
// cannot return its verdicts, so sessions start in acceptEdits (no classifier).
const PERMISSION_MODE = process.env.CLAUDE_PERMISSION_MODE ?? "acceptEdits"

const argv = process.argv.slice(2)
const flags = new Set(argv)
const force = flags.has("--force")
const dryRun = flags.has("--dry-run")
const skipMcp = flags.has("--skip-mcp")
const wantLeanCtx = flags.has("--lean-ctx")
const skipLeanCtx = flags.has("--no-lean-ctx") || flags.has("--skip-lean-ctx")
const help = flags.has("--help") || flags.has("-h")
const KNOWN_FLAGS = new Set([
  "--force",
  "--dry-run",
  "--skip-mcp",
  "--lean-ctx",
  "--no-lean-ctx",
  "--skip-lean-ctx",
  "--help",
  "-h",
])

const color = process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code) => (text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text)
const green = paint("32")
const yellow = paint("33")
const red = paint("31")
const dim = paint("2")

const log = (msg = "") => console.log(msg)
const ok = (msg) => console.log(`${green("ok")}    ${msg}`)
const warn = (msg) => console.log(`${yellow("warn")}  ${msg}`)
const info = (msg) => console.log(`${dim("info")}  ${msg}`)

const RUNTIME_FILES = [
  "state.mjs",
  "remote-ssh.mjs",
  "remote-bash.mjs",
  "remote-guard.mjs",
  "remote-context.mjs",
]

const PERMISSIONS = {
  defaultMode: PERMISSION_MODE,
  allow: [
    "Read",
    "Glob",
    "Grep",
    "Bash(ls *)",
    "Bash(pwd *)",
    "Bash(rg *)",
    "Bash(grep *)",
    "Bash(git status *)",
    "Bash(git diff *)",
    "Bash(git log *)",
    "Bash(git show *)",
    "Bash(git branch *)",
    "Skill",
    "Task",
  ],
  ask: ["Read(./.env)", "Read(./.env.*)"],
  deny: [],
}

function nodeCmd(script) {
  return `"${process.execPath}" "${script}"`
}

function timestamp() {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function backup(file) {
  if (!fs.existsSync(file)) return null

  const base = `${file}.bak-bob-${timestamp()}`
  let dest = base
  let n = 1
  while (fs.existsSync(dest)) dest = `${base}-${n++}`

  fs.copyFileSync(file, dest)
  return dest
}

function dedupe(items) {
  return [...new Set(items)]
}

function installFile(src, dest, label) {
  if (!fs.existsSync(src)) throw new Error(`missing source file: ${src}`)

  const source = fs.readFileSync(src, "utf8")
  if (fs.existsSync(dest) && fs.readFileSync(dest, "utf8") === source) {
    ok(`${label} already up to date`)
    return
  }

  if (dryRun) {
    info(`would install ${label} -> ${dest}`)
    return
  }

  if (fs.existsSync(dest)) {
    const saved = backup(dest)
    if (saved) warn(`${label} backed up to ${saved}`)
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, source)
  ok(`${label} installed -> ${dest}`)
}

/** Append only hook entries whose commands are not already configured. */
function mergeHooks(existing = {}, incoming = {}) {
  const out = { ...existing }

  for (const [event, entries] of Object.entries(incoming)) {
    const current = Array.isArray(out[event]) ? [...out[event]] : []

    for (const entry of entries) {
      const commands = (entry.hooks ?? []).map((hook) => hook.command).filter(Boolean)
      const present = current.some((item) =>
        (item.hooks ?? []).some((hook) => commands.includes(hook.command)),
      )
      if (!present) current.push(entry)
    }

    out[event] = current
  }

  return out
}

function mergePermissions(existing = {}, incoming = {}) {
  if (force) return incoming

  const merged = {
    ...existing,
    allow: dedupe([...(existing.allow ?? []), ...(incoming.allow ?? [])]),
    ask: dedupe([...(existing.ask ?? []), ...(incoming.ask ?? [])]),
    deny: dedupe([...(existing.deny ?? []), ...(incoming.deny ?? [])]),
  }
  // Set the starting mode only when the user has not chosen one.
  if (!merged.defaultMode && incoming.defaultMode) merged.defaultMode = incoming.defaultMode
  return merged
}

function installSettings() {
  const existing = fs.existsSync(SETTINGS) ? readJson(SETTINGS) : {}

  const env = {
    ANTHROPIC_BASE_URL: BASE_URL,
    ANTHROPIC_AUTH_TOKEN: LOCAL_KEY,
    // Cancel any shell-exported API key so the token above is used.
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_MODEL: CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: CLAUDE_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: CLAUDE_MODEL,
    ANTHROPIC_SMALL_FAST_MODEL: CLAUDE_MODEL,
    // Bob's window, so Claude Code does not assume 1M for an unknown model id.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
    API_TIMEOUT_MS: "1200000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  }

  const hooks = {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [{ type: "command", command: nodeCmd(path.join(RUNTIME_DEST, "remote-bash.mjs")) }],
      },
      {
        matcher: "Read|Write|Edit|MultiEdit|Glob|Grep",
        hooks: [{ type: "command", command: nodeCmd(path.join(RUNTIME_DEST, "remote-guard.mjs")) }],
      },
    ],
    UserPromptSubmit: [
      {
        hooks: [
          { type: "command", command: nodeCmd(path.join(RUNTIME_DEST, "remote-context.mjs")) },
        ],
      },
    ],
  }

  const merged = {
    ...existing,
    env: force ? env : { ...(existing.env ?? {}), ...env },
    permissions: mergePermissions(existing.permissions, PERMISSIONS),
    hooks: force ? hooks : mergeHooks(existing.hooks, hooks),
  }

  if (JSON.stringify(merged) === JSON.stringify(existing)) {
    ok("Claude Code settings already up to date")
    return
  }

  if (dryRun) {
    info(`would merge bob-proxy settings into ${SETTINGS}`)
    return
  }

  const saved = backup(SETTINGS)
  if (saved) warn(`existing settings backed up to ${saved}`)

  fs.mkdirSync(CLAUDE_DIR, { recursive: true })
  fs.writeFileSync(SETTINGS, `${JSON.stringify(merged, null, 2)}\n`)
  ok(`Claude Code settings merged -> ${SETTINGS}`)
}

function installMcp() {
  const existing = fs.existsSync(CLAUDE_JSON) ? readJson(CLAUDE_JSON) : {}

  const additions = {
    "bob-remote-ssh": {
      type: "stdio",
      command: process.execPath,
      args: [path.join(RUNTIME_DEST, "remote-ssh.mjs")],
      env: { BOB_STATE_DIR: STATE_DIR },
    },
    ...(skipMcp
      ? {}
      : {
          context7: { type: "http", url: "https://mcp.context7.com/mcp" },
          deepwiki: { type: "http", url: "https://mcp.deepwiki.com/mcp" },
          "sequential-thinking": {
            type: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
          },
        }),
  }

  const merged = {
    ...existing,
    mcpServers: { ...(existing.mcpServers ?? {}), ...additions },
  }

  if (JSON.stringify(merged) === JSON.stringify(existing)) {
    ok("Claude Code MCP servers already up to date")
    return
  }

  if (dryRun) {
    info(`would merge MCP servers into ${CLAUDE_JSON}`)
    return
  }

  const saved = backup(CLAUDE_JSON)
  if (saved) warn(`existing Claude config backed up to ${saved}`)

  fs.writeFileSync(CLAUDE_JSON, `${JSON.stringify(merged, null, 2)}\n`)
  ok(`Claude Code MCP servers merged -> ${CLAUDE_JSON}`)
}

function prewarmSequentialThinking() {
  if (skipMcp) return
  const pkg = "@modelcontextprotocol/server-sequential-thinking"

  if (dryRun) {
    info(`would pre-install ${pkg}`)
    return
  }

  const view = spawnSync("npm", ["view", pkg, "version"], { encoding: "utf-8", timeout: 60000 })
  if (view.status !== 0) {
    warn(`could not resolve ${pkg}; it will be fetched on first use`)
    return
  }

  // Populate the npx cache so the first Claude Code start does not wait on npm.
  const warm = spawnSync(
    "npm",
    ["exec", "--yes", `--package=${pkg}`, "--", "node", "-e", "process.exit(0)"],
    { encoding: "utf-8", timeout: 180000 },
  )

  if (warm.status !== 0) {
    warn(`${pkg} pre-install failed; it will be fetched on first use`)
  } else {
    ok(`${pkg} pre-installed (${view.stdout.trim()})`)
  }
}

function checkClaude() {
  const result = spawnSync("claude", ["--version"], { encoding: "utf-8" })

  if (result.error || result.status !== 0) {
    warn("`claude` was not found on PATH — install Claude Code first, then re-run this installer")
    return
  }

  ok(`Claude Code ${result.stdout.trim()}`)
}

async function main() {
  if (help) {
    log(`bob-proxy Claude Code installer

Usage:
  ./install-claude.sh [--force] [--dry-run] [--skip-mcp] [--lean-ctx | --no-lean-ctx]

Options:
  --force         Replace managed settings keys instead of merging into them
  --dry-run       Print actions without writing anything
  --skip-mcp      Do not add context7, deepwiki, or sequential-thinking
  --lean-ctx      Install lean-ctx without asking (recommended)
  --no-lean-ctx   Do not install lean-ctx
  --help          Show this help

Installs:
  ~/.claude/settings.json        env + permissions + hooks
  ~/.claude.json                 MCP servers (user scope)
  ~/.claude/bob-proxy/           remote SSH MCP server + hooks
  lean-ctx (recommended)         context gateway + ctx_* MCP tools

Environment:
  CLAUDE_CONFIG_DIR              override ~/.claude
  BOB_PROXY_URL                  default http://127.0.0.1:8787
  BOB_PROXY_KEY                  default "local"
  BOB_ANTHROPIC_MODEL            name Claude Code sends, default claude-sonnet-4-6
  BOB_PROXY_MODEL                Bob model id to show, default premium
  CLAUDE_PERMISSION_MODE         starting permission mode, default acceptEdits

DCP is not installed: Claude Code has no equivalent dynamic-context plugin.`)
    return
  }

  const unknown = argv.filter((arg) => !KNOWN_FLAGS.has(arg))
  if (unknown.length > 0) {
    throw new Error(`unknown option(s): ${unknown.join(", ")} (try --help)`)
  }

  if (wantLeanCtx && skipLeanCtx) {
    throw new Error("choose either --lean-ctx or --no-lean-ctx, not both")
  }

  log("bob-proxy Claude Code installer")
  log(dim(`repo:     ${REPO}`))
  log(dim(`claude:   ${CLAUDE_DIR}`))
  log(dim(`base url: ${BASE_URL}`))
  log(dim(`model:    ${CLAUDE_MODEL}  ->  bob:${BOB_MODEL}`))
  log(dim(`mode:     ${PERMISSION_MODE}`))
  log()

  checkClaude()

  log()
  const withLeanCtx = await chooseLeanCtx({
    install: wantLeanCtx,
    skip: skipLeanCtx,
    dryRun,
    info,
  })

  log()
  for (const file of RUNTIME_FILES) {
    installFile(
      path.join(RUNTIME_SRC, file),
      path.join(RUNTIME_DEST, file),
      `remote runtime ${file}`,
    )
  }

  log()
  installSettings()
  installMcp()

  log()
  prewarmSequentialThinking()

  log()
  if (withLeanCtx) {
    await installLeanCtx({ agent: "claude", dryRun, ok, warn, info })
  }

  log()
  ok("installation complete")
  log()
  log("Next steps:")
  log('  export BOB_API_KEY="..."        # same key Bob Shell uses')
  log(`  export BOB_PROXY_KEY="${LOCAL_KEY}"    # must match ANTHROPIC_AUTH_TOKEN`)
  log("  npm start                       # from bob-proxy")
  log()
  log("  claude                          # a new session talks to Bob")
  log("  claude mcp list                 # context7, deepwiki, sequential-thinking, bob-remote-ssh")
  log()
  log(dim("Restart any running Claude Code session so it reloads settings.json."))
  log(dim("If ANTHROPIC_API_KEY is exported in your shell, unset it: it overrides the token."))
}

try {
  await main()
} catch (error) {
  console.error(`${red("error")} ${error.message}`)
  process.exit(1)
}

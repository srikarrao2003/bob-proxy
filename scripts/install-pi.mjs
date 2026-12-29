#!/usr/bin/env node
/**
 * One-shot installer for the bob-proxy Pi coding agent setup.
 *
 * Pi speaks OpenAI-compatible chat completions natively, so it talks directly
 * to bob-serve's `/v1/chat/completions` endpoint. This installer:
 *   - adds the `bob` provider and model to `~/.pi/agent/models.json`,
 *   - sets it as Pi's default provider/model when no default is configured,
 *   - registers the bundled MCP servers (`context7`, `deepwiki`,
 *     `sequential-thinking`) and the `bob-remote-ssh` server in
 *     `~/.pi/agent/mcp.json`,
 *   - installs the remote-SSH MCP server to `~/.pi/agent/bob-proxy/`,
 *   - offers to install lean-ctx (recommended), a local context gateway.
 *
 * Existing configuration is backed up and merged, never silently discarded.
 *
 * Usage:
 *   ./install-pi.sh                 # merge with existing config, back it up
 *   ./install-pi.sh --force         # replace managed keys instead of merging
 *   ./install-pi.sh --dry-run       # show what would happen
 *   ./install-pi.sh --skip-mcp      # do not add the shared MCP servers
 *   ./install-pi.sh --lean-ctx      # install lean-ctx without asking (recommended)
 *   ./install-pi.sh --no-lean-ctx   # do not install lean-ctx
 *
 * Environment:
 *   PI_CODING_AGENT_DIR             override ~/.pi/agent
 *   BOB_PROXY_URL                   default http://127.0.0.1:8787
 *   BOB_PROXY_KEY                   default "local"
 *   BOB_PROXY_MODEL                 default "premium"
 *   BOB_PI_MODEL_NAME               default "Bob Premium"
 *   BOB_STATE_DIR                   default ~/.local/state/bob-proxy
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { chooseLeanCtx, installLeanCtx } from "./lean-ctx.mjs"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")
const MODELS = path.join(AGENT_DIR, "models.json")
const SETTINGS = path.join(AGENT_DIR, "settings.json")
const MCP = path.join(AGENT_DIR, "mcp.json")
const RUNTIME_SRC = path.join(REPO, "claude")
const RUNTIME_DEST = path.join(AGENT_DIR, "bob-proxy")
const STATE_DIR =
  process.env.BOB_STATE_DIR ?? path.join(os.homedir(), ".local", "state", "bob-proxy")

const BASE_URL = (process.env.BOB_PROXY_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "")
const LOCAL_KEY = process.env.BOB_PROXY_KEY ?? "local"
const BOB_MODEL = process.env.BOB_PROXY_MODEL ?? "premium"
const MODEL_NAME = process.env.BOB_PI_MODEL_NAME ?? "Bob Premium"
const PROVIDER = "bob"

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

// Only the files needed by the stdio remote-SSH MCP server.
const RUNTIME_FILES = ["state.mjs", "remote-ssh.mjs"]
const EXTENSION_SRC = path.join(REPO, "claude", "remote-extension.ts")
const EXTENSION_DEST = path.join(AGENT_DIR, "extensions", "bob-remote-ssh.ts")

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

function writeJson(file, value, label) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const saved = backup(file)
  if (saved) warn(`${label} backed up to ${saved}`)
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  ok(`${label} written -> ${file}`)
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

/** Bob's OpenAI-compatible provider entry for Pi's models.json. */
function bobProvider() {
  return {
    name: "IBM Bob",
    baseUrl: `${BASE_URL}/v1`,
    api: "openai-completions",
    apiKey: LOCAL_KEY,
    headers: {
      // Lets bob-serve tag usage records as Pi sessions.
      "x-bob-client": "pi",
    },
    compat: {
      // Pi sends only what Bob accepts; omit OpenAI-only request fields.
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      supportsFinishReason: true,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: "openai",
      promptCacheKeyMode: "disabled",
      supportsLongCacheRetention: false,
    },
    models: [
      {
        id: BOB_MODEL,
        name: MODEL_NAME,
        input: ["text", "image"],
        reasoning: false,
        contextWindow: 200000,
        maxTokens: 64000,
        cost: { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 },
      },
    ],
  }
}

function installModels() {
  const existing = fs.existsSync(MODELS) ? readJson(MODELS) : {}
  const merged = {
    ...existing,
    $schema: existing.$schema ?? "https://pi.dev/schemas/models.schema.json",
    providers: {
      ...(existing.providers ?? {}),
      [PROVIDER]: bobProvider(),
    },
  }

  if (JSON.stringify(merged) === JSON.stringify(existing)) {
    ok("Pi Bob provider already up to date")
    return
  }

  if (dryRun) {
    info(`would merge Bob provider into ${MODELS}`)
    return
  }

  writeJson(MODELS, merged, "Pi models config")
}

function installSettings() {
  const existing = fs.existsSync(SETTINGS) ? readJson(SETTINGS) : {}
  const merged = { ...existing }

  if (force || !merged.defaultProvider) merged.defaultProvider = PROVIDER
  if (force || !merged.defaultModel) merged.defaultModel = BOB_MODEL

  if (merged.defaultProvider !== PROVIDER || merged.defaultModel !== BOB_MODEL) {
    info(
      `keeping existing Pi default ${merged.defaultProvider ?? "(auto)"}/${merged.defaultModel ?? "(auto)"} (use --force to switch to ${PROVIDER}/${BOB_MODEL})`,
    )
  }

  if (JSON.stringify(merged) === JSON.stringify(existing)) {
    ok("Pi settings already up to date")
    return
  }

  if (dryRun) {
    info(`would merge Bob defaults into ${SETTINGS}`)
    return
  }

  writeJson(SETTINGS, merged, "Pi settings")
}

function installMcp() {
  const existing = fs.existsSync(MCP) ? readJson(MCP) : {}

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
    ok("Pi MCP servers already up to date")
    return
  }

  if (dryRun) {
    info(`would merge MCP servers into ${MCP}`)
    return
  }

  writeJson(MCP, merged, "Pi MCP config")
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

  // Populate the npx cache so the first Pi start does not wait on npm.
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

function checkPi() {
  const result = spawnSync("pi", ["--version"], { encoding: "utf-8" })

  if (result.error || result.status !== 0) {
    warn("`pi` was not found on PATH — install Pi first, then re-run this installer")
    return
  }

  ok(`Pi ${result.stdout.trim()}`)
}

async function main() {
  if (help) {
    log(`bob-proxy Pi coding agent installer

Usage:
  bob-proxy install pi [options]
  ./install-pi.sh [options]

Options:
  --force         Replace managed keys (defaults, provider) instead of preserving them
  --dry-run       Print actions without writing anything
  --skip-mcp      Do not add context7, deepwiki, or sequential-thinking
  --lean-ctx      Install lean-ctx without asking (recommended)
  --no-lean-ctx   Do not install lean-ctx
  --help          Show this help

Installs:
  ~/.pi/agent/models.json        Bob provider (bob) on /v1/chat/completions
  ~/.pi/agent/settings.json      default provider/model when unset
  ~/.pi/agent/mcp.json           context7, deepwiki, sequential-thinking, bob-remote-ssh
  ~/.pi/agent/bob-proxy/         remote SSH MCP server
  ~/.pi/agent/extensions/        bob-remote-ssh extension (tool call interception)
  lean-ctx (recommended)         context gateway + ctx_* MCP tools

Environment:
  PI_CODING_AGENT_DIR            override ~/.pi/agent
  BOB_PROXY_URL                  default http://127.0.0.1:8787
  BOB_PROXY_KEY                  default "local"
  BOB_PROXY_MODEL                Bob model id, default premium
  BOB_PI_MODEL_NAME              display name, default "Bob Premium"`)
    return
  }

  const unknown = argv.filter((arg) => !KNOWN_FLAGS.has(arg))
  if (unknown.length > 0) {
    throw new Error(`unknown option(s): ${unknown.join(", ")} (try --help)`)
  }

  if (wantLeanCtx && skipLeanCtx) {
    throw new Error("choose either --lean-ctx or --no-lean-ctx, not both")
  }

  log("bob-proxy Pi coding agent installer")
  log(dim(`repo:     ${REPO}`))
  log(dim(`agent:    ${AGENT_DIR}`))
  log(dim(`base url: ${BASE_URL}/v1`))
  log(dim(`model:    ${PROVIDER}/${BOB_MODEL} (${MODEL_NAME})`))
  log()

  checkPi()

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
  installFile(
    EXTENSION_SRC,
    EXTENSION_DEST,
    "Pi remote-SSH extension",
  )

  log()
  installModels()
  installSettings()
  installMcp()

  log()
  prewarmSequentialThinking()

  log()
  if (withLeanCtx) {
    await installLeanCtx({ agent: "pi", dryRun, ok, warn, info })
  }

  log()
  ok("installation complete")
  log()
  log("Next steps:")
  log('  export BOB_API_KEY="..."        # same key Bob Shell uses')
  log(`  export BOB_PROXY_KEY="${LOCAL_KEY}"    # must match the apiKey in models.json`)
  log("  bob-proxy start                 # or: npm start (foreground)")
  log()
  log("  pi                              # starts with provider bob")
  log(`  pi --model ${PROVIDER}/${BOB_MODEL} "explain this repo"`)
  log("  pi --list-models                # shows bob/" + BOB_MODEL)
  log()
  log(dim("Restart any running Pi session so it reloads models.json, mcp.json, and settings.json."))
}

try {
  await main()
} catch (error) {
  console.error(`${red("error")} ${error.message}`)
  process.exit(1)
}

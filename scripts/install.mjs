#!/usr/bin/env node
/**
 * One-shot installer for the bob-proxy OpenCode setup.
 *
 * It prepares everything OpenCode needs in a single run:
 *   1. verifies OpenCode is on PATH,
 *   2. pre-installs / checks the bundled MCP servers
 *      (context7, deepwiki, sequential-thinking),
 *   3. installs config/opencode.providers.jsonc as
 *      ~/.config/opencode/opencode.jsonc (merged with any existing config),
 *   4. installs the remote SSH plugin, the tuned DCP config, and its agent,
 *   5. removes the legacy prune-context plugin if it is still present,
 *   6. offers to install lean-ctx (recommended), a local context gateway.
 *
 * Usage:
 *   ./install.sh                 # merge with existing config, back it up
 *   ./install.sh --force         # replace opencode.jsonc with the template
 *   ./install.sh --dry-run       # show what would happen
 *   ./install.sh --skip-mcp      # do not pre-install or probe MCP servers
 *   ./install.sh --lean-ctx      # install lean-ctx without asking (recommended)
 *   ./install.sh --no-lean-ctx   # do not install lean-ctx
 *
 * Environment:
 *   OPENCODE_CONFIG_DIR          override ~/.config/opencode
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { chooseLeanCtx, installLeanCtx } from "./lean-ctx.mjs"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CONFIG_DIR = process.env.OPENCODE_CONFIG_DIR ?? path.join(os.homedir(), ".config", "opencode")
const TEMPLATE = path.join(REPO, "config", "opencode.providers.jsonc")
const TARGET = path.join(CONFIG_DIR, "opencode.jsonc")
const PLUGIN_SRC = path.join(REPO, "plugins", "remote.ts")
const PLUGIN_DEST = path.join(CONFIG_DIR, "plugins", "remote.ts")
const DCP_CONFIG_SRC = path.join(REPO, "config", "dcp.jsonc")
const DCP_CONFIG_DEST = path.join(CONFIG_DIR, "dcp.jsonc")
const LEGACY_PRUNE_DEST = path.join(CONFIG_DIR, "plugins", "prune-context.ts")
const AGENT_SRC = path.join(REPO, "config", "agent", "remote.md")
const AGENT_DEST = path.join(CONFIG_DIR, "agent", "remote.md")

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

/* ------------------------------------------------------------------ */
/* JSONC                                                              */
/* ------------------------------------------------------------------ */

/** Remove // and block comments without touching string contents. */
function stripComments(text) {
  let out = ""
  let inString = false
  let inLine = false
  let inBlock = false

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]

    if (inLine) {
      if (c === "\n") {
        inLine = false
        out += c
      }
      continue
    }

    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false
        i++
      } else if (c === "\n") {
        out += c
      }
      continue
    }

    if (inString) {
      out += c
      if (c === "\\") {
        out += text[++i] ?? ""
      } else if (c === '"') {
        inString = false
      }
      continue
    }

    if (c === '"') {
      inString = true
      out += c
      continue
    }

    if (c === "/" && n === "/") {
      inLine = true
      i++
      continue
    }

    if (c === "/" && n === "*") {
      inBlock = true
      i++
      continue
    }

    out += c
  }

  return out
}

/** Remove trailing commas without touching string contents. */
function stripTrailingCommas(text) {
  let out = ""
  let inString = false

  for (let i = 0; i < text.length; i++) {
    const c = text[i]

    if (inString) {
      out += c
      if (c === "\\") {
        out += text[++i] ?? ""
      } else if (c === '"') {
        inString = false
      }
      continue
    }

    if (c === '"') {
      inString = true
      out += c
      continue
    }

    if (c === ",") {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === "}" || text[j] === "]") continue
    }

    out += c
  }

  return out
}

function parseJsonc(text) {
  return JSON.parse(stripTrailingCommas(stripComments(text)))
}

function readJsonc(file) {
  return parseJsonc(fs.readFileSync(file, "utf-8"))
}

/* ------------------------------------------------------------------ */
/* Merge                                                              */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Deep merge where `incoming` wins on conflicts. */
function deepMerge(base, incoming) {
  if (!isPlainObject(base) || !isPlainObject(incoming)) return incoming

  const out = { ...base }
  for (const [key, value] of Object.entries(incoming)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value
  }
  return out
}

function dedupe(items) {
  const seen = new Set()
  return items.filter((item) => {
    const key = JSON.stringify(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Package identity for a plugin entry, ignoring a pinned version.
 * Handles "name", "name@1.2.3", "@scope/name", and "@scope/name@1.2.3".
 */
function pluginPackageKey(entry) {
  const spec = isPlainObject(entry) ? entry.package : entry
  if (typeof spec !== "string") return null
  const at = spec.lastIndexOf("@")
  return at > 0 ? spec.slice(0, at) : spec
}

/**
 * Union plugin entries. Template entries replace an existing entry with the
 * same package (ignoring version), so the pinned DCP version wins while every
 * other plugin the user has configured is preserved.
 */
function mergePlugins(existing, incoming) {
  if (!Array.isArray(existing)) return incoming
  if (!Array.isArray(incoming)) return existing

  const out = [...existing]
  for (const entry of incoming) {
    const key = pluginPackageKey(entry)
    const index = key == null ? -1 : out.findIndex((item) => pluginPackageKey(item) === key)
    if (index === -1) out.push(entry)
    else out[index] = entry
  }
  return dedupe(out)
}

/**
 * Merge the template into an existing config.
 *
 * - template values win for keys it owns (bob provider, bundled MCP servers),
 * - unrelated keys (agents, other providers, memory MCP, model, ...) survive,
 * - permissions and plugins are unioned instead of replaced.
 */
function mergeConfig(existing, template) {
  const merged = deepMerge(existing, template)
  if (Array.isArray(existing.permissions) && Array.isArray(template.permissions)) {
    merged.permissions = dedupe([...existing.permissions, ...template.permissions])
  }
  if (Array.isArray(existing.plugins) && Array.isArray(template.plugins)) {
    merged.plugins = mergePlugins(existing.plugins, template.plugins)
  }
  return merged
}

/* ------------------------------------------------------------------ */
/* Files                                                              */
/* ------------------------------------------------------------------ */

function timestamp() {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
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

function installFile(src, dest, label) {
  if (!fs.existsSync(src)) throw new Error(`missing source file: ${src}`)

  const source = fs.readFileSync(src, "utf-8")

  if (fs.existsSync(dest)) {
    const current = fs.readFileSync(dest, "utf-8")
    if (current === source) {
      ok(`${label} already up to date`)
      return
    }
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

function removeLegacyPrune() {
  if (!fs.existsSync(LEGACY_PRUNE_DEST)) return

  if (dryRun) {
    info(`would remove legacy context prune plugin -> ${LEGACY_PRUNE_DEST}`)
    return
  }

  const saved = backup(LEGACY_PRUNE_DEST)
  fs.unlinkSync(LEGACY_PRUNE_DEST)
  ok(`legacy context prune plugin removed${saved ? ` (backup: ${saved})` : ""}`)
}

function installConfig() {
  if (!fs.existsSync(TEMPLATE)) throw new Error(`missing template: ${TEMPLATE}`)

  const template = readJsonc(TEMPLATE)
  const exists = fs.existsSync(TARGET)
  const existing = exists ? readJsonc(TARGET) : null

  if (exists && !force) {
    const merged = mergeConfig(existing, template)
    if (JSON.stringify(merged) === JSON.stringify(existing)) {
      ok("OpenCode config already up to date")
      return
    }

    if (dryRun) {
      info(`would merge ${path.relative(REPO, TEMPLATE)} into ${TARGET}`)
      return
    }

    const saved = backup(TARGET)
    if (saved) warn(`existing config backed up to ${saved}`)

    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.writeFileSync(TARGET, `${JSON.stringify(merged, null, 2)}\n`)
    ok(`OpenCode config merged -> ${TARGET}`)
    return
  }

  if (dryRun) {
    info(`would install ${path.relative(REPO, TEMPLATE)} -> ${TARGET}`)
    return
  }

  if (exists) {
    const saved = backup(TARGET)
    if (saved) warn(`existing config backed up to ${saved}`)
  }

  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  fs.writeFileSync(TARGET, `${JSON.stringify(template, null, 2)}\n`)
  ok(`OpenCode config installed -> ${TARGET}`)
}

/* ------------------------------------------------------------------ */
/* MCP                                                                */
/* ------------------------------------------------------------------ */

async function probeRemote(name, url) {
  if (dryRun) {
    info(`would check remote MCP ${name} (${url})`)
    return
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12000)

  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
      headers: { accept: "application/json, text/event-stream" },
    })
    ok(`MCP ${name} reachable (HTTP ${response.status})`)
  } catch (error) {
    const reason = error.name === "AbortError" ? "timeout" : error.message
    warn(`MCP ${name} not reachable (${reason}); config is still installed`)
  } finally {
    clearTimeout(timer)
  }
}

function preinstallLocal(name, command) {
  if (!Array.isArray(command) || command.length === 0) {
    warn(`MCP ${name} has no command; skipping pre-install`)
    return
  }

  const [bin, ...args] = command
  if (dryRun) {
    info(`would pre-install local MCP ${name}: ${command.join(" ")}`)
    return
  }

  if (bin !== "npx" && bin !== "bunx") {
    ok(`MCP ${name} uses ${bin}; nothing to pre-install`)
    return
  }

  const pkg = args.find((arg) => !arg.startsWith("-"))
  if (!pkg) {
    warn(`MCP ${name} has no package to pre-install`)
    return
  }

  const view = spawnSync("npm", ["view", pkg, "version"], { encoding: "utf-8", timeout: 60000 })
  if (view.status !== 0) {
    warn(`MCP ${name}: could not resolve ${pkg}; it will be fetched on first use`)
    return
  }

  const version = view.stdout.trim()
  ok(`MCP ${name} package available: ${pkg}@${version}`)

  // Populate the npx cache now so OpenCode's first start does not wait on npm.
  const warm = spawnSync(
    "npm",
    ["exec", "--yes", `--package=${pkg}`, "--", "node", "-e", "process.exit(0)"],
    { encoding: "utf-8", timeout: 180000 },
  )

  if (warm.status !== 0) {
    warn(`MCP ${name}: pre-install of ${pkg} failed; it will be fetched on first use`)
  } else {
    ok(`MCP ${name} pre-installed (${pkg}@${version})`)
  }
}

async function prepareMcp(template) {
  const servers = template.mcp?.servers ?? {}
  const names = Object.keys(servers)

  if (names.length === 0) {
    warn("no MCP servers found in the template")
    return
  }

  info(`preparing MCP servers: ${names.join(", ")}`)

  for (const name of names) {
    const server = servers[name]
    if (server.type === "remote") {
      await probeRemote(name, server.url)
    } else if (server.type === "local") {
      preinstallLocal(name, server.command)
    } else {
      warn(`MCP ${name} has unknown type '${server.type}'; skipping`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

function checkOpencode() {
  const result = spawnSync("opencode", ["--version"], { encoding: "utf-8" })

  if (result.error || result.status !== 0) {
    warn("`opencode` was not found on PATH — install OpenCode first, then re-run ./install.sh")
    return
  }

  ok(`OpenCode ${result.stdout.trim()}`)
}

async function main() {
  if (help) {
    log(`bob-proxy installer

Usage:
  bob-proxy install opencode [options]
  ./install.sh [options]

Options:
  --force         Replace opencode.jsonc with the template instead of merging
  --dry-run       Print actions without writing anything
  --skip-mcp      Do not pre-install or probe MCP servers
  --lean-ctx      Install lean-ctx without asking (recommended)
  --no-lean-ctx   Do not install lean-ctx
  --help          Show this help

Installs:
  ~/.config/opencode/opencode.jsonc          config + bob provider + MCP servers + DCP
  ~/.config/opencode/plugins/remote.ts       remote SSH plugin
  ~/.config/opencode/dcp.jsonc               tuned dynamic context pruning config
  ~/.config/opencode/agent/remote.md         remote SSH agent
  lean-ctx (recommended)                     context gateway + ctx_* MCP tools

Environment:
  OPENCODE_CONFIG_DIR                      override ~/.config/opencode`)
    return
  }

  const unknown = argv.filter((arg) => !KNOWN_FLAGS.has(arg))
  if (unknown.length > 0) {
    throw new Error(`unknown option(s): ${unknown.join(", ")} (try --help)`)
  }

  if (wantLeanCtx && skipLeanCtx) {
    throw new Error("choose either --lean-ctx or --no-lean-ctx, not both")
  }

  log("bob-proxy installer")
  log(dim(`repo:   ${REPO}`))
  log(dim(`config: ${CONFIG_DIR}`))
  log()

  checkOpencode()

  const template = readJsonc(TEMPLATE)

  log()
  const withLeanCtx = await chooseLeanCtx({
    install: wantLeanCtx,
    skip: skipLeanCtx,
    dryRun,
    info,
  })

  log()
  if (skipMcp) {
    info("skipping MCP preparation (--skip-mcp)")
  } else {
    await prepareMcp(template)
  }

  log()
  installConfig()

  log()
  installFile(PLUGIN_SRC, PLUGIN_DEST, "remote SSH plugin")
  installFile(DCP_CONFIG_SRC, DCP_CONFIG_DEST, "dynamic context pruning config")
  installFile(AGENT_SRC, AGENT_DEST, "remote SSH agent")
  removeLegacyPrune()

  log()
  if (withLeanCtx) {
    await installLeanCtx({ agent: "opencode", dryRun, ok, warn, info })
  }

  log()
  ok("installation complete")
  log()
  log("Next steps:")
  log('  export BOB_API_KEY="..."        # same key Bob Shell uses')
  log('  export BOB_PROXY_KEY="local"    # any value; OpenCode sends it as a bearer')
  log("  bob-proxy start                 # or: npm start (foreground)")
  log("  bob-proxy status                # is it running?")
  log("  opencode models | grep bob      # should show bob/premium")
  log()
  log(dim("OpenCode reloads config automatically. Run /reload if it was already open."))
}

main().catch((error) => {
  console.error(`${red("error")} ${error.message}`)
  process.exit(1)
})

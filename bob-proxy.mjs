#!/usr/bin/env node
/**
 * bob-proxy — manage the local Bob proxy.
 *
 * Usage:
 *   bob-proxy start              Start the proxy in the background
 *   bob-proxy stop               Stop the background proxy
 *   bob-proxy restart            Restart the background proxy
 *   bob-proxy status             Show whether the proxy is running
 *   bob-proxy logs [-f]          Show (or follow) the proxy log
 *   bob-proxy check              Smoke-test the running proxy (like `npm run smoke`)
 *   bob-proxy run                Run the proxy in the foreground
 *   bob-proxy install opencode   Install the OpenCode config (like ./install.sh)
 *   bob-proxy install claude     Install the Claude Code config (like ./install-claude.sh)
 *   bob-proxy install pi         Install the Pi coding agent config (like ./install-pi.sh)
 *   bob-proxy usage [args]       Show recorded token usage
 *
 *   bob-proxy --version
 *   bob-proxy --help
 */

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { STATE_DIR } from "./src/usage.mjs"

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SERVE = path.join(ROOT, "src", "bob-serve.mjs")
const SMOKE = path.join(ROOT, "scripts", "smoke.mjs")
const USAGE = path.join(ROOT, "scripts", "usage.mjs")
const INSTALLERS = {
  opencode: path.join(ROOT, "scripts", "install.mjs"),
  claude: path.join(ROOT, "scripts", "install-claude.mjs"),
  pi: path.join(ROOT, "scripts", "install-pi.mjs"),
}

const PID_FILE = path.join(STATE_DIR, "bob-proxy.pid")
const LOG_FILE = path.join(STATE_DIR, "bob-proxy.log")

// Client-facing address. A wildcard bind is still reachable on loopback.
const BIND_HOST = process.env.BOB_PROXY_HOST ?? "127.0.0.1"
const HOST = BIND_HOST === "0.0.0.0" || BIND_HOST === "::" ? "127.0.0.1" : BIND_HOST
const PORT = process.env.BOB_PROXY_PORT ?? "8787"
const BASE_URL = `http://${HOST}:${PORT}`
const LOCAL_KEY = process.env.BOB_PROXY_KEY || ""

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version
  } catch {
    return "unknown"
  }
})()

const log = (msg = "") => console.log(msg)

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Validate Bob API credentials by testing the /admin/v1/profile endpoint.
 * Returns { valid: true } on success, or { valid: false, error: "..." } on failure.
 */
async function validateBobAuth(timeoutMs = 5000) {
  const API_KEY = process.env.BOB_API_KEY || process.env.BOBSHELL_API_KEY || ""
  const GATEWAY = (process.env.BOB_GATEWAY_URL ?? "https://api.us-east.bob.ibm.com").replace(/\/+$/, "")

  if (!API_KEY) {
    return { valid: false, error: "BOB_API_KEY is not set" }
  }

  try {
    const response = await fetch(`${GATEWAY}/admin/v1/profile`, {
      headers: {
        authorization: `apikey ${API_KEY}`,
        "user-agent": `bob-proxy/${VERSION}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => "")
      if (response.status === 401 || response.status === 403) {
        return {
          valid: false,
          error: `Authentication failed (${response.status}). Your BOB_API_KEY may be invalid or expired.\nPlease log in to https://bob.ibm.com with your w3id and generate a new API key.`,
        }
      }
      return {
        valid: false,
        error: `Bob API returned ${response.status}: ${text.slice(0, 200)}`,
      }
    }

    const body = await response.json()
    const instance = body.instances?.[0]
    if (!instance) {
      return {
        valid: false,
        error: "This account has no Bob instance. Please check your access at https://bob.ibm.com",
      }
    }

    return {
      valid: true,
      instanceName: instance.instance_name,
      instanceID: instance.instance_id,
      teamID: instance.teams?.[0]?.id ?? null,
    }
  } catch (err) {
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return {
        valid: false,
        error: `Connection timeout to Bob API (${GATEWAY}). Check your network connection.`,
      }
    }
    return {
      valid: false,
      error: `Network error: ${err.message}`,
    }
  }
}

/** Any HTTP response means the server is up; only network errors mean down. */
async function probe(timeoutMs = 1500) {
  try {
    const response = await fetch(`${BASE_URL}/health`, {
      headers: LOCAL_KEY ? { authorization: `Bearer ${LOCAL_KEY}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { up: true, status: response.status, body: await response.json().catch(() => null) }
  } catch {
    return { up: false }
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readPid() {
  try {
    return Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10)
  } catch {
    return null
  }
}

function removePidFile() {
  try {
    fs.unlinkSync(PID_FILE)
  } catch {
    // already gone
  }
}

/** Last resort when the pid file is missing or stale. */
function findPids() {
  const result = spawnSync("pgrep", ["-f", "src/bob-serve.mjs"], { encoding: "utf8" })
  if (result.status !== 0 || !result.stdout) return []
  return result.stdout
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => pidAlive(pid))
}

function runningPids() {
  const pid = readPid()
  if (pidAlive(pid)) return [pid]
  return findPids()
}

async function waitForUp(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await probe(1000)).up) return true
    await sleep(200)
  }
  return false
}

async function waitForDown(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await probe(500)).up && runningPids().length === 0) return true
    await sleep(200)
  }
  return false
}

function tailLog(lines = 20) {
  try {
    const text = fs.readFileSync(LOG_FILE, "utf8").trimEnd().split("\n")
    log(text.slice(-lines).join("\n"))
  } catch {
    log(`(no log yet at ${LOG_FILE})`)
  }
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

async function start() {
  const existing = runningPids()
  if (existing.length > 0 || (await probe()).up) {
    log(`bob-proxy is already running on ${BASE_URL}${existing[0] ? ` (pid ${existing[0]})` : ""}`)
    return 0
  }

  if (!process.env.BOB_API_KEY && !process.env.BOBSHELL_API_KEY) {
    log("BOB_API_KEY is not set. Export it before starting the proxy.")
    return 1
  }

  // Validate Bob API credentials before starting
  log("validating Bob API credentials...")
  const authResult = await validateBobAuth()
  if (!authResult.valid) {
    log()
    log("❌ Authentication failed:")
    log(authResult.error)
    log()
    return 1
  }

  log(`✓ authenticated to Bob instance: ${authResult.instanceName}`)
  if (authResult.teamID) {
    log(`  team: ${authResult.teamID}`)
  }
  log()

  fs.mkdirSync(STATE_DIR, { recursive: true })
  const fd = fs.openSync(LOG_FILE, "a")
  const child = spawn(process.execPath, [SERVE], {
    cwd: ROOT,
    env: process.env,
    detached: true,
    stdio: ["ignore", fd, fd],
  })
  child.unref()
  fs.closeSync(fd)

  if (child.pid) fs.writeFileSync(PID_FILE, `${child.pid}\n`)

  log(`starting bob-proxy on ${BASE_URL} (pid ${child.pid})`)
  if (await waitForUp()) {
    log(`bob-proxy is running on ${BASE_URL}`)
    log(`log:   ${LOG_FILE}`)
    return 0
  }

  log("bob-proxy failed to start. Last log lines:")
  tailLog()
  return 1
}

async function stop() {
  const pids = runningPids()
  if (pids.length === 0 && !(await probe()).up) {
    removePidFile()
    log("bob-proxy is not running")
    return 0
  }

  for (const pid of pids) {
    log(`stopping bob-proxy (pid ${pid})`)
    try {
      process.kill(pid, "SIGTERM")
    } catch {
      // already gone
    }
  }

  if (await waitForDown()) {
    removePidFile()
    log("bob-proxy stopped")
    return 0
  }

  for (const pid of pids) {
    log(`force-killing bob-proxy (pid ${pid})`)
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already gone
    }
  }
  removePidFile()
  log("bob-proxy stopped")
  return 0
}

async function restart() {
  const stopCode = await stop()
  if (stopCode !== 0) return stopCode
  await sleep(300)
  return start()
}

async function status() {
  const pids = runningPids()
  const health = await probe()

  if (!health.up) {
    log("bob-proxy is not running")
    if (pids.length > 0) log(`(stale processes: ${pids.join(", ")})`)
    return 1
  }

  log(`bob-proxy is running on ${BASE_URL}${pids[0] ? ` (pid ${pids[0]})` : ""}`)

  if (health.status === 401) {
    log("warning: /health returned 401 — BOB_PROXY_KEY does not match the running proxy")
    return 0
  }

  const body = health.body ?? {}
  if (body.gateway) log(`gateway: ${body.gateway}`)
  if (body.profile?.instanceName) log(`profile: ${body.profile.instanceName}`)
  if (Array.isArray(body.models) && body.models.length > 0) log(`models:  ${body.models.join(", ")}`)
  if (body.usage_file) log(`usage:   ${body.usage_file}`)
  log(`log:     ${LOG_FILE}`)
  return 0
}

function logs(argv) {
  const follow = argv.includes("-f") || argv.includes("--follow")
  if (follow) {
    const child = spawn("tail", ["-f", LOG_FILE], { stdio: "inherit" })
    return new Promise((resolve) => {
      child.on("exit", (code) => resolve(code ?? 0))
      child.on("error", () => {
        log(`(no log yet at ${LOG_FILE})`)
        resolve(0)
      })
    })
  }
  tailLog(40)
  return 0
}

function runInherit(script, argv, env = {}) {
  const result = spawnSync(process.execPath, [script, ...argv], {
    cwd: ROOT,
    stdio: "inherit",
    // Keep the delegated tools pointed at the proxy this CLI manages.
    env: { BOB_PROXY_URL: BASE_URL, ...process.env, ...env },
  })
  return result.status ?? 1
}

function help() {
  log(`bob-proxy ${VERSION} — manage the local Bob proxy

Usage:
  bob-proxy <command> [args]

Commands:
  start              Start the proxy in the background
  stop               Stop the background proxy
  restart            Restart the background proxy
  status             Show whether the proxy is running
  logs [-f]          Show (or follow) the proxy log
  run                Run the proxy in the foreground
  check              Smoke-test the running proxy (like 'npm run smoke')
  install opencode   Install the OpenCode config (like ./install.sh)
  install claude     Install the Claude Code config (like ./install-claude.sh)
  install pi         Install the Pi coding agent config (like ./install-pi.sh)
  usage [args]       Show recorded token usage (session id, --json)

Options:
  -h, --help         Show this help
  -v, --version      Show the version

Environment:
  BOB_API_KEY      Required: Bob API key
  BOB_PROXY_KEY    Optional: local auth key (default: none)
  BOB_GATEWAY_URL  Optional: Bob gateway (default: https://api.us-east.bob.ibm.com)
  BOB_PROXY_PORT   Optional: proxy port (default: 8787)
  BOB_PROXY_HOST   Optional: proxy host (default: 127.0.0.1)
  BOB_USAGE_DIR    Optional: state dir for usage/pid/log (default: ~/.local/state/bob-proxy)

Files:
  ${PID_FILE}
  ${LOG_FILE}`)
}

/* ------------------------------------------------------------------ *
 * Dispatch
 * ------------------------------------------------------------------ */

async function main(argv) {
  const [command, ...rest] = argv

  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      help()
      return command === undefined ? 1 : 0
    case "version":
    case "-v":
    case "--version":
      log(VERSION)
      return 0
    case "start":
      return start()
    case "stop":
      return stop()
    case "restart":
      return restart()
    case "status":
      return status()
    case "logs":
    case "log":
      return logs(rest)
    case "run":
    case "serve":
      return runInherit(SERVE, rest)
    case "check":
    case "smoke":
      return runInherit(SMOKE, rest)
    case "usage":
      return runInherit(USAGE, rest)
    case "install": {
      const target = rest[0]
      if (!target || !INSTALLERS[target]) {
        log(`usage: bob-proxy install <opencode|claude|pi>`)
        return 1
      }
      return runInherit(INSTALLERS[target], rest.slice(1))
    }
    default:
      log(`unknown command: ${command}`)
      log("run 'bob-proxy --help' for usage")
      return 1
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`error: ${error.message}`)
    process.exit(1)
  })

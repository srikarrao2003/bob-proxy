#!/usr/bin/env node
/**
 * Shared lean-ctx integration for the bob-proxy installers.
 *
 * lean-ctx is a recommended (but optional) local context gateway: it compresses
 * tool output, caches reads, and adds the ctx_* MCP tools. Both installers ask
 * before installing it, default to yes, and honour --lean-ctx / --no-lean-ctx.
 *
 * The binary is installed with lean-ctx's official installer, which verifies the
 * release SHA-256 before installing to ~/.local/bin. Wiring into OpenCode or
 * Claude Code is delegated to `lean-ctx init --agent <tool>` so up-to-date agent
 * layout, rules, and hooks come from lean-ctx itself.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

export const LEAN_CTX_INSTALL_URL =
  "https://raw.githubusercontent.com/yvgude/lean-ctx/main/skills/lean-ctx/scripts/install.sh"

const FALLBACK_BIN = path.join(os.homedir(), ".local", "bin", "lean-ctx")

const AGENT_LABELS = {
  opencode: "OpenCode",
  claude: "Claude Code",
  pi: "Pi",
}

/** Absolute path to the lean-ctx binary, or null when it is not installed. */
export function findLeanCtx() {
  const explicit = process.env.LEAN_CTX_BIN
  if (explicit && fs.existsSync(explicit)) return explicit

  const which = spawnSync("which", ["lean-ctx"], { encoding: "utf-8" })
  if (which.status === 0) {
    const found = which.stdout.trim().split("\n")[0]
    if (found) return found
  }

  return fs.existsSync(FALLBACK_BIN) ? FALLBACK_BIN : null
}

/** Read one line from the terminal without pulling in a full readline UI. */
function readAnswer(question) {
  process.stdout.write(question)

  return new Promise((resolve) => {
    let buffer = ""

    const finish = (value) => {
      process.stdin.off("data", onData)
      process.stdin.off("end", onEnd)
      process.stdin.pause()
      resolve(value)
    }

    const onData = (chunk) => {
      buffer += chunk.toString()
      const newline = buffer.indexOf("\n")
      if (newline !== -1) finish(buffer.slice(0, newline))
    }

    const onEnd = () => finish(null)

    process.stdin.setEncoding("utf-8")
    process.stdin.on("data", onData)
    process.stdin.on("end", onEnd)
    process.stdin.resume()
  })
}

/**
 * Decide whether lean-ctx should be installed.
 *
 * - `--lean-ctx` installs without asking,
 * - `--no-lean-ctx` skips it,
 * - otherwise the user is asked, with yes as the recommended default,
 * - without a TTY the recommended default (install) applies so unattended
 *   installs stay complete.
 */
export async function chooseLeanCtx({ install, skip, dryRun, info }) {
  if (skip) {
    info("skipping lean-ctx (--no-lean-ctx)")
    return false
  }

  if (install) return true

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    info(
      dryRun
        ? "would install lean-ctx (recommended)"
        : "installing lean-ctx (recommended; pass --no-lean-ctx to skip)",
    )
    return true
  }

  const answer = (await readAnswer("\nInstall lean-ctx? (recommended) [Y/n] ")) ?? ""
  const yes = ["", "y", "yes"].includes(answer.trim().toLowerCase())
  if (!yes) info("skipping lean-ctx (you chose no)")
  return yes
}

/**
 * Install lean-ctx when needed and configure it for one agent.
 * Returns true when lean-ctx was installed/configured (or was already wired).
 */
export async function installLeanCtx({ agent, dryRun, ok, warn, info }) {
  const label = AGENT_LABELS[agent] ?? agent
  let bin = findLeanCtx()

  if (!bin) {
    if (dryRun) {
      info(`would install lean-ctx (recommended) and configure ${label}`)
      return false
    }

    info("installing lean-ctx (upstream installer verifies the release checksum)")
    const result = spawnSync(
      "bash",
      ["-c", `curl -fsSL ${LEAN_CTX_INSTALL_URL} | bash`],
      { encoding: "utf-8", timeout: 600000 },
    )

    if (result.error) {
      warn(`lean-ctx install failed (${result.error.message}); re-run the installer to retry`)
      return false
    }

    if (result.status !== 0) {
      const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().split("\n")
      const reason = output[output.length - 1] || `exit code ${result.status}`
      warn(`lean-ctx install failed (${reason}); re-run the installer to retry`)
      return false
    }

    bin = findLeanCtx()
    if (!bin) {
      warn("lean-ctx installer finished but no binary was found on PATH or in ~/.local/bin")
      return false
    }

    ok(`lean-ctx installed -> ${bin}`)
  } else {
    const version = spawnSync(bin, ["--version"], { encoding: "utf-8" })
    ok(
      version.status === 0
        ? `lean-ctx already installed: ${version.stdout.trim()}`
        : `lean-ctx already installed -> ${bin}`,
    )
  }

  if (dryRun) {
    info(`would configure lean-ctx for ${label}`)
    return false
  }

  const init = spawnSync(bin, ["init", "--agent", agent], {
    encoding: "utf-8",
    timeout: 180000,
  })

  if (init.error) {
    warn(`lean-ctx could not configure ${label} (${init.error.message})`)
    return false
  }

  if (init.status !== 0) {
    const output = `${init.stderr ?? ""}\n${init.stdout ?? ""}`.trim().split("\n")
    const reason = output[output.length - 1] || `exit code ${init.status}`
    warn(`lean-ctx could not configure ${label} (${reason}); run: lean-ctx init --agent ${agent}`)
    return false
  }

  ok(`lean-ctx configured for ${label}`)
  return true
}

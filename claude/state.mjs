/**
 * Shared remote-SSH state for the Claude Code integration.
 *
 * The MCP server writes this file when a connection opens or closes, and the
 * hooks read it before every tool call. Keeping it on disk means the state
 * survives across the separate processes Claude Code spawns for hooks.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const STATE_DIR =
  process.env.BOB_STATE_DIR ?? path.join(os.homedir(), ".local", "state", "bob-proxy")
export const STATE_FILE = path.join(STATE_DIR, "remote-ssh.json")

const EMPTY_STATE = { host: null, controlPath: null, cwd: "~" }

export function readState() {
  try {
    return { ...EMPTY_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }
  } catch {
    return { ...EMPTY_STATE }
  }
}

export function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`)
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

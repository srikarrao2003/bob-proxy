#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook for Bash.
 *
 * While a remote SSH session is active, rewrite the command so it runs on the
 * remote host through the existing ControlMaster socket. Mirrors the OpenCode
 * remote plugin's shell wrapping.
 */

import fs from "node:fs"
import { readState, shellQuote } from "./state.mjs"

function respond(value) {
  process.stdout.write(JSON.stringify(value))
}

let input = {}
try {
  input = JSON.parse(fs.readFileSync(0, "utf8") || "{}")
} catch {
  respond({})
  process.exit(0)
}

const state = readState()
if (!state.host || !state.controlPath || input.tool_name !== "Bash") {
  respond({})
  process.exit(0)
}

const toolInput = input.tool_input ?? {}
if (typeof toolInput.command !== "string") {
  respond({})
  process.exit(0)
}

// AIX images keep GNU tools under /opt/freeware/bin; harmless elsewhere.
const remote = `export PATH=/opt/freeware/bin:$PATH; cd ${shellQuote(state.cwd)} 2>/dev/null || true; ${toolInput.command}`
const wrapped = `ssh -S ${shellQuote(state.controlPath)} ${shellQuote(state.host)} ${shellQuote(remote)}`

respond({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    updatedInput: { ...toolInput, command: wrapped },
  },
})

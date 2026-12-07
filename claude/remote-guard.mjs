#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook for local file tools.
 *
 * While a remote SSH session is active, deny Read/Write/Edit/Glob/Grep so the
 * agent edits through Bash on the remote host instead, matching the OpenCode
 * remote plugin.
 */

import fs from "node:fs"
import { readState } from "./state.mjs"

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "NotebookEdit"])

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
if (!state.host || !FILE_TOOLS.has(input.tool_name)) {
  respond({})
  process.exit(0)
}

respond({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: `Tool '${input.tool_name}' is disabled while connected to remote SSH host '${state.host}'. Use Bash (cat, rg, grep, sed, git, ...) to inspect or edit remote files.`,
  },
})

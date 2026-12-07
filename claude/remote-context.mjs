#!/usr/bin/env node
/**
 * Claude Code UserPromptSubmit hook.
 *
 * Injects the active remote-SSH context into the conversation, mirroring the
 * system-prompt note the OpenCode remote plugin adds.
 */

import fs from "node:fs"
import { readState } from "./state.mjs"

function respond(value) {
  process.stdout.write(JSON.stringify(value))
}

try {
  JSON.parse(fs.readFileSync(0, "utf8") || "{}")
} catch {
  respond({})
  process.exit(0)
}

const state = readState()
if (!state.host) {
  respond({})
  process.exit(0)
}

respond({
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext: [
      "[REMOTE SSH MODE ACTIVE]",
      `Connected host: ${state.host}`,
      `Remote working directory: ${state.cwd}`,
      `- Every Bash command is automatically wrapped and executed on ${state.host} via SSH ControlMaster.`,
      "- Local file tools (Read, Write, Edit, Glob, Grep) are denied; use Bash commands (cat, rg, grep, sed, git, etc.) to inspect and modify files on the remote host.",
      "- Use ssh_disconnect when asked to switch back to local.",
    ].join("\n"),
  },
})

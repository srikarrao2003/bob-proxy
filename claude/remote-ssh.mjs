#!/usr/bin/env node
/**
 * Minimal stdio MCP server exposing ssh_connect / ssh_disconnect.
 *
 * It speaks newline-delimited JSON-RPC directly so it needs no npm packages,
 * which keeps the Claude Code installer dependency-free.
 */

import readline from "node:readline"
import { execFileSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import { readState, writeState } from "./state.mjs"

const NAME = "bob-remote-ssh"
const VERSION = "1.0.0"

const TOOLS = [
  {
    name: "ssh_connect",
    description:
      "Connect to a remote SSH host (from ~/.ssh/config) using an SSH ControlMaster connection. While connected, every Bash command runs on the remote host and local file tools are disabled.",
    inputSchema: {
      type: "object",
      properties: {
        host: {
          type: "string",
          description: "SSH host alias from ~/.ssh/config or user@hostname",
        },
      },
      required: ["host"],
      additionalProperties: false,
    },
  },
  {
    name: "ssh_disconnect",
    description: "Disconnect from the active remote SSH session and return to local execution.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
]

function text(value, isError = false) {
  return {
    content: [{ type: "text", text: String(value) }],
    ...(isError ? { isError: true } : {}),
  }
}

function closeControl(state) {
  if (!state?.host || !state?.controlPath) return
  try {
    execFileSync("ssh", ["-S", state.controlPath, "-O", "exit", state.host], { stdio: "ignore" })
  } catch {
    // already closed
  }
}

function sshConnect(args) {
  const host = args?.host
  if (!host) return text("Missing required argument: host", true)

  closeControl(readState())

  const controlPath = path.join(os.tmpdir(), `claude-ssh-${process.pid}-${Date.now()}`)

  try {
    execFileSync(
      "ssh",
      [
        "-MNf",
        "-o",
        "ControlPersist=yes",
        "-o",
        "BatchMode=yes",
        "-S",
        controlPath,
        host,
      ],
      { stdio: "pipe", encoding: "utf-8" },
    )

    const cwd =
      execFileSync("ssh", ["-S", controlPath, host, "pwd"], { encoding: "utf-8" }).trim() || "~"

    writeState({ host, controlPath, cwd })
    return text(
      `Connected to remote host '${host}' (initial working directory: ${cwd}). All Bash commands now execute on ${host}.`,
    )
  } catch (error) {
    return text(
      `Failed to connect to '${host}' via SSH: ${error?.stderr || error?.message || String(error)}`,
      true,
    )
  }
}

function sshDisconnect() {
  const state = readState()
  if (!state.host) return text("Already in local mode (no active SSH connection).")

  closeControl(state)
  writeState({ host: null, controlPath: null, cwd: "~" })
  return text(`Disconnected from '${state.host}'. Switched back to the local environment.`)
}

async function handle(message) {
  const { method, params } = message

  switch (method) {
    case "initialize":
      return {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: VERSION },
      }

    case "ping":
      return {}

    case "tools/list":
      return { tools: TOOLS }

    case "tools/call": {
      const name = params?.name
      const args = params?.arguments ?? {}
      if (name === "ssh_connect") return sshConnect(args)
      if (name === "ssh_disconnect") return sshDisconnect()
      return text(`Unknown tool: ${name}`, true)
    }

    default:
      // resources/prompts are not advertised, but answer harmlessly.
      if (method === "resources/list") return { resources: [] }
      if (method === "prompts/list") return { prompts: [] }
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on("line", async (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  if (message.id === undefined) return // notification, no response

  try {
    const result = await handle(message)
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`)
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: error.code ?? -32603, message: error.message },
      })}\n`,
    )
  }
})

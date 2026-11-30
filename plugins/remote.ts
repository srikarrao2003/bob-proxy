import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"

interface RemoteState {
  host: string | null
  controlPath: string | null
  cwd: string
}

const state: RemoteState = {
  host: null,
  controlPath: null,
  cwd: "~",
}

const LOCAL_FILE_TOOLS = new Set(["read", "write", "edit", "patch", "glob", "grep"])

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export default Plugin.define({
  id: "remote-ssh",
  async setup(ctx) {
    // 1. Register ssh_connect and ssh_disconnect tools using the V2 Tool Transform API
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ssh_connect",
        description: "Connect to a remote SSH host (from ~/.ssh/config) using an SSH ControlMaster connection.",
        input: {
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
        async execute(input) {
          const { host } = input as { host: string }

          if (state.host && state.controlPath) {
            try {
              execFileSync("ssh", ["-S", state.controlPath, "-O", "exit", state.host], { stdio: "ignore" })
            } catch {}
          }

          const controlPath = path.join(os.tmpdir(), `opencode-ssh-${process.pid}-${Date.now()}`)

          try {
            execFileSync(
              "ssh",
              [
                "-MNf",
                "-o", "ControlPersist=yes",
                "-o", "BatchMode=yes",
                "-S", controlPath,
                host,
              ],
              { stdio: "pipe", encoding: "utf-8" }
            )

            const pwdOut = execFileSync(
              "ssh",
              ["-S", controlPath, host, "pwd"],
              { encoding: "utf-8" }
            ).trim()

            state.host = host
            state.controlPath = controlPath
            state.cwd = pwdOut || "~"

            return {
              content: `Connected to remote host '${host}' (initial working directory: ${state.cwd}). All shell/bash commands now execute on ${host}.`,
            }
          } catch (err: any) {
            return {
              content: `Failed to connect to '${host}' via SSH: ${err?.stderr || err?.message || String(err)}`,
            }
          }
        },
      })

      editor.add({
        name: "ssh_disconnect",
        description: "Disconnect from the active remote SSH session and return to local execution.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        async execute() {
          if (!state.host || !state.controlPath) {
            return { content: "Already in local mode (no active SSH connection)." }
          }
          const prevHost = state.host
          try {
            execFileSync("ssh", ["-S", state.controlPath, "-O", "exit", state.host], { stdio: "ignore" })
          } catch {}

          state.host = null
          state.controlPath = null
          state.cwd = "~"

          return { content: `Disconnected from '${prevHost}'. Switched back to local Mac environment.` }
        },
      })
    })

    // 2. Intercept tool executions in V2
    await ctx.tool.hook("execute.before", (event) => {
      if (!state.host || !state.controlPath) return

      if (LOCAL_FILE_TOOLS.has(event.tool)) {
        throw new Error(
          `Tool '${event.tool}' is disabled while connected to remote SSH host '${state.host}'. Use the bash/shell tool to inspect or edit remote AIX files.`
        )
      }

      if (event.tool === "bash" || event.tool === "shell") {
        const input = event.input as { command?: string }
        if (!input || typeof input.command !== "string") return

        // Prepend /opt/freeware/bin for AIX GNU toolchain compatibility & run over SSH ControlMaster
        const remoteCmd = `export PATH=/opt/freeware/bin:$PATH; cd ${shellQuote(state.cwd)} 2>/dev/null || true; ${input.command}`
        input.command = `ssh -S ${shellQuote(state.controlPath)} ${shellQuote(state.host)} ${shellQuote(remoteCmd)}`
      }
    })

    // 3. Inject active SSH context into the V2 session system prompt
    await ctx.session.hook("context", (event) => {
      if (!state.host) return
      event.system.push({
        type: "text",
        text: [
          `[REMOTE SSH MODE ACTIVE]`,
          `Connected host: ${state.host}`,
          `Remote working directory: ${state.cwd}`,
          `- Every bash/shell command is automatically wrapped and executed on ${state.host} via SSH ControlMaster.`,
          `- Local file tools (read, write, edit, patch, glob, grep) are disabled; use bash commands (cat, rg, grep, sed, git, etc.) to inspect and modify files on the AIX server.`,
          `- Use ssh_disconnect when asked to switch back to local.`,
        ].join("\n"),
      })
    })

    // 4. Clean up ControlMaster socket when plugin unloads
    return () => {
      if (state.host && state.controlPath) {
        try {
          execFileSync("ssh", ["-S", state.controlPath, "-O", "exit", state.host], { stdio: "ignore" })
        } catch {}
      }
    }
  },
})

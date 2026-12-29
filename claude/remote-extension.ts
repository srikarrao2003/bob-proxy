/**
 * Pi extension for bob-remote-ssh MCP server integration.
 *
 * Intercepts shell tool calls while connected to a remote SSH host, wraps them
 * to execute on the remote server via ControlMaster, and blocks local file
 * tools (including lean-ctx's ctx_* tools) just like the OpenCode remote
 * plugin.
 */

import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const STATE_DIR =
  process.env.BOB_STATE_DIR ?? path.join(os.homedir(), ".local", "state", "bob-proxy");
const STATE_FILE = path.join(STATE_DIR, "remote-ssh.json");

interface RemoteState {
  host: string | null;
  controlPath: string | null;
  cwd: string;
}

const EMPTY_STATE: RemoteState = { host: null, controlPath: null, cwd: "~" };

function readState(): RemoteState {
  try {
    return { ...EMPTY_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
  } catch {
    return { ...EMPTY_STATE };
  }
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Pi built-in shell tools plus the lean-ctx/MCP shell aliases.
const SHELL_TOOLS = new Set(["bash", "shell", "ctx_shell"]);

// Pi built-in file tools and their lean-ctx/MCP equivalents. pi-lean-ctx with
// routeShell replaces bash with ctx_shell and also exposes ctx_* file tools.
const LOCAL_FILE_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
  "ctx_read",
  "ctx_write",
  "ctx_edit",
  "ctx_patch",
  "ctx_grep",
  "ctx_find",
  "ctx_ls",
  "ctx_tree",
  "ctx_glob",
  "ctx_search",
  "ctx_compose",
  "ctx_callgraph",
  "ctx_execute",
]);

function wrapCommand(command: string, host: string, controlPath: string, cwd: string): string {
  // AIX images keep GNU tools under /opt/freeware/bin
  const remoteCmd = `export PATH=/opt/freeware/bin:$PATH; cd ${shellQuote(cwd)} 2>/dev/null || true; ${command}`;
  return `ssh -S ${shellQuote(controlPath)} ${shellQuote(host)} ${shellQuote(remoteCmd)}`;
}

function blockedResult(toolName: string, host: string) {
  return {
    block: true,
    reason: `Tool '${toolName}' is disabled while connected to remote SSH host '${host}'. Use shell commands (bash/ctx_shell) to inspect or edit remote files.`,
    terminate: false,
  };
}

function wrapShellInput(
  input: Record<string, unknown>,
  host: string,
  controlPath: string,
  cwd: string,
): void {
  if (typeof input.command !== "string") return;
  input.command = wrapCommand(input.command, host, controlPath, cwd);
  // A remote cwd passed to an MCP shell tool must not be used for the local spawn.
  if (typeof input.cwd === "string") delete input.cwd;
}

export default function (pi: ExtensionAPI) {
  // Intercept tool calls
  pi.on("tool_call", async (event) => {
    const state = readState();
    const host = state.host;
    const controlPath = state.controlPath;

    // Not connected - pass through
    if (!host || !controlPath) return;

    const toolName = event.toolName;
    const input = (event as { input?: Record<string, unknown> }).input;

    // ctx_call can invoke lean-ctx tools that are not first-class Pi tools.
    if (toolName === "ctx_call" && input) {
      const target = typeof input.name === "string" ? input.name : "";
      const args = input.arguments;
      if (LOCAL_FILE_TOOLS.has(target)) return blockedResult(target, host);
      if (
        SHELL_TOOLS.has(target) &&
        args &&
        typeof args === "object" &&
        !Array.isArray(args)
      ) {
        wrapShellInput(args as Record<string, unknown>, host, controlPath, state.cwd);
      }
      return;
    }

    // Block local file tools when connected to remote
    if (LOCAL_FILE_TOOLS.has(toolName)) {
      return blockedResult(toolName, host);
    }

    // Wrap shell commands to run on remote host
    if (SHELL_TOOLS.has(toolName) && input) {
      wrapShellInput(input, host, controlPath, state.cwd);
    }
  });

  // Inject remote context into system prompt
  pi.on("before_agent_start", async () => {
    const state = readState();

    if (!state.host || !state.controlPath) return;

    // Inject remote SSH context
    return {
      message: {
        customType: "bob-remote-ssh-context",
        content: [
          `[REMOTE SSH MODE ACTIVE]`,
          `Connected host: ${state.host}`,
          `Remote working directory: ${state.cwd}`,
          `- Every shell command (bash, shell, ctx_shell) is automatically wrapped and executed on ${state.host} via SSH ControlMaster.`,
          `- Local file tools (read, write, edit, grep, find, ls and ctx_* equivalents) are disabled; use shell commands (cat, rg, grep, sed, git, etc.) to inspect and modify files on the remote server.`,
          `- Use ssh_disconnect (from bob-remote-ssh MCP server) when asked to switch back to local.`,
        ].join("\n"),
        display: false,
      },
    };
  });
}

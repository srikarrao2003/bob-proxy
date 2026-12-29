/**
 * Pi extension for bob-remote-ssh MCP server integration.
 * 
 * Intercepts bash commands while connected to remote SSH host, wraps them
 * to execute on the remote server via ControlMaster, and blocks local file
 * tools just like the OpenCode remote plugin.
 */

import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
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

const LOCAL_FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

export default function (pi: ExtensionAPI) {
  // Intercept tool calls
  pi.on("tool_call", async (event, ctx) => {
    const state = readState();
    
    // Not connected - pass through
    if (!state.host || !state.controlPath) return;

    // Block local file tools when connected to remote
    if (LOCAL_FILE_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: `Tool '${event.toolName}' is disabled while connected to remote SSH host '${state.host}'. Use bash commands to inspect or edit remote files.`,
        terminate: false,
      };
    }

    // Wrap bash commands to run on remote host
    if (isToolCallEventType("bash", event)) {
      const originalCommand = event.input.command;
      
      // AIX images keep GNU tools under /opt/freeware/bin
      const remoteCmd = `export PATH=/opt/freeware/bin:$PATH; cd ${shellQuote(state.cwd)} 2>/dev/null || true; ${originalCommand}`;
      const wrappedCmd = `ssh -S ${shellQuote(state.controlPath)} ${shellQuote(state.host)} ${shellQuote(remoteCmd)}`;
      
      // Mutate the input in place
      event.input.command = wrappedCmd;
    }
  });

  // Inject remote context into system prompt
  pi.on("before_agent_start", async (event, ctx) => {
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
          `- Every bash command is automatically wrapped and executed on ${state.host} via SSH ControlMaster.`,
          `- Local file tools (read, write, edit, grep, find, ls) are disabled; use bash commands (cat, rg, grep, sed, git, etc.) to inspect and modify files on the remote server.`,
          `- Use ssh_disconnect (from bob-remote-ssh MCP server) when asked to switch back to local.`,
        ].join("\n"),
        display: false,
      },
    };
  });
}

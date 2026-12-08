#!/usr/bin/env bash
#
# One-shot installer for the bob-proxy Claude Code setup.
# Run this right after installing Claude Code:
#
#   ./install-claude.sh
#
# It configures Claude Code's Anthropic endpoint (bob-serve), MCP servers,
# permissions, and the remote SSH workflow. It also offers to install lean-ctx
# (recommended). Existing configuration is backed up and merged, never silently
# discarded.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js >= 20 is required, but 'node' was not found on PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "error: Node.js >= 20 is required (found $(node --version))." >&2
  exit 1
fi

exec node "${HERE}/scripts/install-claude.mjs" "$@"

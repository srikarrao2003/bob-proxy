#!/usr/bin/env bash
#
# One-shot installer for the bob-proxy OpenCode setup.
# Run this right after installing OpenCode:
#
#   ./install.sh
#
# It installs the OpenCode config (Bob provider + MCP servers + DCP), the
# remote SSH plugin, the tuned dynamic context pruning config, and the remote
# SSH agent. It also offers to install lean-ctx (recommended). Existing
# configuration is backed up and merged, never silently discarded.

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

exec node "${HERE}/scripts/install.mjs" "$@"

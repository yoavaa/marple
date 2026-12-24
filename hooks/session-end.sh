#!/bin/bash
# marple SessionEnd hook (DL#02 "Hook"): save stdin, start the extractor detached, exit at once.
# Must never slow down or break Claude Code's exit, so every failure path logs and exits 0.
[ -n "$MARPLE_DISABLE" ] && exit 0
home="${MARPLE_HOME:-$HOME/.marple}"
mkdir -p "$home/hook-inputs" 2>/dev/null || exit 0
f="$home/hook-inputs/$(date +%s)-$$.json"
cat > "$f" 2>/dev/null || exit 0

# node is not always on PATH (nvm/fnm, agentapi-launched sessions): DL#02 phase 0.
NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ]; then
  NODE=$(ls -d "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/aliases/default/bin/node \
    /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node 2>/dev/null | tail -1)
fi
if [ ! -x "$NODE" ]; then
  echo "$(date -u +%FT%TZ) hook: node not found; input kept for --all: $f" >> "$home/marple.log"
  exit 0
fi

( nohup "$NODE" "${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}/src/extract.ts" --hook-input "$f" \
    >> "$home/marple.log" 2>&1 < /dev/null & )
exit 0

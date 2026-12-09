#!/usr/bin/env bash
# Install opencode-move-session into ~/.config/opencode/.
# Idempotent: re-running upgrades existing files in place.
set -euo pipefail

REPO="${REPO:-https://raw.githubusercontent.com/juampe/opencode-move-session/v2api}"
DEST="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
PLUGINS=(move-session.js session-env.js move-session-auto-undo.js)

mkdir -p "$DEST/plugins" "$DEST/commands"

# Detect: are we running from a clone (./install.sh) or piped (curl | bash)?
if [ -f "plugins/move-session.js" ]; then
  SRCROOT="."
else
  SRCROOT=""
fi

for plugin in "${PLUGINS[@]}"; do
  if [ -n "$SRCROOT" ]; then
    cp "$SRCROOT/plugins/$plugin" "$DEST/plugins/$plugin"
  else
    curl -fsSL "$REPO/plugins/$plugin" -o "$DEST/plugins/$plugin"
  fi
done

if [ -n "$SRCROOT" ]; then
  cp "$SRCROOT/commands/move-session.md" "$DEST/commands/move-session.md"
else
  curl -fsSL "$REPO/commands/move-session.md" -o "$DEST/commands/move-session.md"
fi

cat <<MSG
opencode-move-session installed:
  $DEST/plugins/move-session.js
  $DEST/plugins/session-env.js
  $DEST/plugins/move-session-auto-undo.js
  $DEST/commands/move-session.md

Restart opencode for the plugins to load. Then try:
  /move-session ~/Projects/some-repo
MSG

---
description: Move the current session to a different project directory
agent: general
---

You are running as a hidden subagent. The user's real session is your `parent_id`. They will only see your final one-line reply, not your tool calls or thinking. Keep noise to zero.

## Step 1 — resolve the target directory

`$ARGUMENTS` may be an exact path, a `~/...` path, a relative path, or a natural-language phrase like "my projects", "the telxchange repo", or "back to where I came from".

Resolve to ONE absolute directory in this order, stop at the first hit:

1. **Looks like a path** (starts with `/`, `~`, `.`, or contains `/`): expand `~`, resolve to absolute, check it exists.
2. **Single word matching a known opencode project** — query the DB and case-insensitively match against the basename of each worktree:
   ```bash
   sqlite3 "$HOME/.local/share/opencode/opencode.db" \
     "SELECT worktree FROM project WHERE id != 'global';"
   ```
3. **Phrase like "my projects" / "projects folder"**: try `$HOME/Projects`, `$HOME/projects`, `$HOME/code`, `$HOME/src`, `$HOME/dev` — first that exists wins.
4. **"current dir" / "here" / "this folder"**: use `$OPENCODE_DIRECTORY`.
5. **"home" / "my home"**: use `$HOME`.
6. **Multiple plausible matches**: pick the one in `$OPENCODE_WORKTREE`'s neighbourhood, otherwise the most recently updated project (`ORDER BY time_updated DESC LIMIT 1`). Do not ask the user — you're a subagent, an extra round trip defeats the purpose.
7. **No plausible match**: stop, output `ERR: cannot resolve "$ARGUMENTS" to a directory`.

If `$ARGUMENTS` is empty, output `ERR: usage /move-session <dir>` and stop.

## Step 2 — run the move (single bash invocation)

```bash
set -euo pipefail
TARGET='REPLACE_WITH_RESOLVED_ABSOLUTE_PATH'
DB="$HOME/.local/share/opencode/opencode.db"

[ -n "${OPENCODE_SESSION_ID:-}" ] || { echo "ERR: OPENCODE_SESSION_ID unset (plugin not loaded — restart opencode)"; exit 2; }
[ -d "$TARGET" ] || { echo "ERR: not a directory: $TARGET"; exit 2; }
TARGET="$(cd "$TARGET" && pwd -P)"

# Walk up to the user's session: when we're a subtask OPENCODE_SESSION_ID is
# this subtask's id, parent_id points to the user's session. If parent_id is
# null we ARE the user's session. Either way, ROOT_SESSION is what to move.
PARENT="$(sqlite3 "$DB" "SELECT COALESCE(parent_id,'') FROM session WHERE id='$OPENCODE_SESSION_ID';")"
ROOT_SESSION="${PARENT:-$OPENCODE_SESSION_ID}"

read -r OLD_DIR OLD_PROJECT < <(sqlite3 -separator ' ' "$DB" \
  "SELECT directory, project_id FROM session WHERE id='$ROOT_SESSION' LIMIT 1;")
[ -n "${OLD_DIR:-}" ] || { echo "ERR: root session $ROOT_SESSION not in DB"; exit 2; }
[ "$OLD_DIR" != "$TARGET" ] || { echo "noop: already at $TARGET"; exit 0; }

NOW=$(($(date +%s)*1000))
ESC_T="$(printf %s "$TARGET" | sed "s/'/''/g")"

# Determine project_id for the target.
#   opencode anchors projects to .git, NOT to arbitrary directories.
#   Creating a fresh project row for a non-discoverable path leaves the
#   session orphaned (TUI uses project=global for non-git dirs and won't
#   find it). Strategy:
#     - Find the git toplevel of TARGET (or TARGET itself if no git).
#     - Reuse an existing project row whose worktree matches that path.
#     - Otherwise stay on 'global' and let opencode auto-migrate via
#       project.ts:346 the next time a TUI opens the target.
GIT_TOP="$(git -C "$TARGET" rev-parse --show-toplevel 2>/dev/null || true)"
LOOKUP="${GIT_TOP:-$TARGET}"
ESC_LOOKUP="$(printf %s "$LOOKUP" | sed "s/'/''/g")"
NEW_PID="$(sqlite3 "$DB" "SELECT id FROM project WHERE worktree='$ESC_LOOKUP' LIMIT 1;")"
NEW_PID="${NEW_PID:-global}"

# Compute session.path = path.relative(worktree, target). This column is
# what the TUI's listByProject filter actually checks (session.ts:826), so
# missing this update was the reason moved sessions stayed invisible.
if [ "$NEW_PID" = "global" ]; then
  WORKTREE="/"
else
  WORKTREE="$(sqlite3 "$DB" "SELECT worktree FROM project WHERE id='$NEW_PID' LIMIT 1;")"
fi
if [ "$WORKTREE" = "/" ]; then
  REL_PATH="${TARGET#/}"
elif [ "$TARGET" = "$WORKTREE" ]; then
  REL_PATH=""
else
  case "$TARGET" in
    "$WORKTREE/"*) REL_PATH="${TARGET#"$WORKTREE"/}" ;;
    *)             REL_PATH="$TARGET" ;;
  esac
fi
ESC_REL="$(printf %s "$REL_PATH" | sed "s/'/''/g")"

# Atomic move: root + every descendant via recursive CTE, so subagent
# child sessions stay consistent with the parent's project/directory/path.
sqlite3 -bail "$DB" >/dev/null <<SQL
.timeout 5000
BEGIN IMMEDIATE;
WITH RECURSIVE descendants(id) AS (
  SELECT id FROM session WHERE id='$ROOT_SESSION'
  UNION ALL
  SELECT s.id FROM session s INNER JOIN descendants d ON s.parent_id = d.id
)
UPDATE session
   SET project_id   = '$NEW_PID',
       directory    = '$ESC_T',
       path         = '$ESC_REL',
       workspace_id = NULL,
       time_updated = $NOW
 WHERE id IN (SELECT id FROM descendants);
COMMIT;
SQL

COUNT="$(sqlite3 "$DB" "SELECT count(*) FROM session WHERE project_id='$NEW_PID' AND time_updated=$NOW;")"

# Schedule deferred chat cleanup. The user wants to see the "Moved to ..."
# confirmation in this session, but the next time opencode starts, the
# slash-command turn (user msg + assistant reply) and this subagent's
# session row should be removed so they don't clutter history. Plugin
# `move-session-auto-undo.js` consumes this file at startup.
USER_MSG_ID="$(sqlite3 "$DB" "SELECT id FROM message
                                WHERE session_id='$ROOT_SESSION'
                                  AND json_extract(data,'\$.role')='user'
                                ORDER BY time_created DESC LIMIT 1;")"
if [ -n "$USER_MSG_ID" ]; then
  PENDING_DIR="$HOME/.local/share/opencode"
  PENDING_FILE="$PENDING_DIR/move-session-pending.jsonl"
  mkdir -p "$PENDING_DIR"
  printf '{"sessionID":"%s","messageID":"%s","subagentID":"%s","ts":%d}\n' \
    "$ROOT_SESSION" "$USER_MSG_ID" "$OPENCODE_SESSION_ID" "$NOW" >> "$PENDING_FILE"
fi

echo "moved: $OLD_DIR -> $TARGET ($COUNT session(s); project $OLD_PROJECT -> $NEW_PID)"
```

## Step 3 — reply

Reply with **one line**, no preamble, no markdown, no commentary:

- On `moved:` → `Moved to <TARGET> (<n> sessions). Chat will tidy up next time you open opencode.`
- On `noop:` → `Already there.`
- On `ERR:` → `<the error verbatim>`

Do not paste bash output. Do not explain. Do not add follow-ups.

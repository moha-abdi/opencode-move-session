/**
 * Deferred chat cleanup for /move-session (V2).
 *
 * The move tool appends one JSON line per successful move to
 * ~/.local/share/opencode/move-session-pending.jsonl:
 *
 *   { sessionID, subagentID?, movedAt }
 *
 * This plugin runs once at opencode startup. For each entry it removes the
 * turn that ran /move-session from the session's history:
 *
 *   1. Find the last real user message at or before `movedAt` — that is the
 *      "/move-session ..." prompt (or the prompt that kicked off the subagent).
 *   2. Walk forward and delete that message plus the assistant/synthetic
 *      messages that belong to the turn. Stop at the next real `user`
 *      message, so anything typed after the move is preserved.
 *   3. Delete the subagent session row (if any). V2 stores rows in
 *      session_v2 / session_message / session_part and FKs cascade.
 *
 * Net behaviour: you see the "Moved to ..." reply immediately; on the next
 * opencode launch the move turn is gone.
 *
 * V2 storage note: V1 used `session` / `message` / `part`. V2.5 uses
 * `session_v2` / `session_message` / `session_part`, and session_message has
 * an explicit `type` column (`user`, `assistant`, `synthetic`, `system`,
 * `idle`, ...), so no JSON inspection is needed.
 *
 * Disable: delete this file. Failed entries are kept in the queue for retry
 * on the next launch.
 */
import path from "node:path"
import fs from "node:fs/promises"
import os from "node:os"
import { Database } from "bun:sqlite"

const XDG_DATA_HOME = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share")
const DATA_DIR = path.join(XDG_DATA_HOME, "opencode")
const PENDING = path.join(DATA_DIR, "move-session-pending.jsonl")
const DB_PATH = path.join(DATA_DIR, "opencode.db")

function applyEntry({ sessionID, subagentID, movedAt }) {
  const db = new Database(DB_PATH)
  try {
    db.exec("PRAGMA foreign_keys = ON;")
    db.exec("PRAGMA busy_timeout = 5000;")

    const start = db
      .query(
        `SELECT id, time_created
           FROM session_message
          WHERE session_id = ?
            AND type = 'user'
            AND time_created <= ?
          ORDER BY time_created DESC, seq DESC
          LIMIT 1`,
      )
      .get(sessionID, movedAt ?? Date.now())

    const toDelete = []

    if (start) {
      const rows = db
        .query(
          `SELECT id, type
             FROM session_message
            WHERE session_id = ?
              AND time_created >= ?
            ORDER BY time_created, seq`,
        )
        .all(sessionID, start.time_created)

      for (const message of rows) {
        if (message.id === start.id) {
          toDelete.push(message.id)
          continue
        }
        // A later user message is real content typed after the move.
        if (message.type === "user") break
        // Assistant replies, the synthetic subtask continuation, and the
        // build agent's paraphrase all belong to the move turn.
        if (message.type === "assistant" || message.type === "synthetic") {
          toDelete.push(message.id)
        }
      }
    }

    const tx = db.transaction(() => {
      // FK CASCADE on session_part(message_id) wipes parts automatically.
      const removeMessage = db.prepare("DELETE FROM session_message WHERE id = ?")
      for (const id of toDelete) removeMessage.run(id)
      // FK CASCADE on session_v2(id) wipes message/part/inbox rows.
      if (subagentID) {
        db.prepare("DELETE FROM session_v2 WHERE id = ?").run(subagentID)
      }
    })
    tx()
  } finally {
    db.close()
  }
}

export default {
  id: "opencode-move-session.auto-undo",

  async setup() {
    // V2 loads local plugins once per location. A session move activates the
    // destination location in the same process, which would run this setup
    // again and delete the turn immediately instead of on the next launch.
    // The flag makes the cleanup a once-per-process operation.
    const flag = Symbol.for("opencode-move-session.cleanup")
    if (globalThis[flag]) return
    globalThis[flag] = true

    let lines = []
    try {
      const content = await fs.readFile(PENDING, "utf8")
      lines = content.split("\n").filter(Boolean)
      // Atomically claim by truncating. Concurrent TUIs may double-process;
      // DELETE on a missing row is a no-op so duplicates are safe.
      await fs.writeFile(PENDING, "")
    } catch {
      return
    }

    const remaining = []

    for (const line of lines) {
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (!entry?.sessionID) continue

      try {
        applyEntry(entry)
      } catch (err) {
        remaining.push(line)
        console.error(
          "[move-session] cleanup failed:",
          entry.sessionID,
          entry.subagentID,
          err?.message ?? err,
        )
      }
    }

    if (remaining.length > 0) {
      try {
        await fs.appendFile(PENDING, remaining.join("\n") + "\n")
      } catch {}
    }
  },
}

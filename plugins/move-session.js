/**
 * V2 plugin: registers the `move_session` tool used by /move-session.
 *
 * V2 exposes a first-class session move API:
 *
 *   ctx.session.move({ sessionID, directory })
 *
 * It resolves the project for the destination, rewrites the session's
 * project/directory/path, and recursively moves child (subagent) sessions.
 * That replaces the direct SQLite UPDATEs the V1 command used to do.
 *
 * The tool is intentionally thin: the command passes the user's raw argument
 * and this file turns it into an absolute directory. That keeps the slash
 * command free of shell/`sqlite3` dependencies.
 */
import path from "node:path"
import os from "node:os"
import fs from "node:fs"
import { Database } from "bun:sqlite"

const XDG_DATA_HOME = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share")
const DATA_DIR = path.join(XDG_DATA_HOME, "opencode")
const DB_PATH = path.join(DATA_DIR, "opencode.db")
const PENDING = path.join(DATA_DIR, "move-session-pending.jsonl")

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function commonPrefixLength(a, b) {
  const pa = path.resolve(a).split(path.sep)
  const pb = path.resolve(b).split(path.sep)
  let n = 0
  while (n < pa.length && n < pb.length && pa[n] === pb[n]) n++
  return n
}

/** Read-only lookup of known projects, used for bare-name targets. */
function knownProjects() {
  try {
    const db = new Database(DB_PATH, { readonly: true })
    try {
      return db
        .query(
          "SELECT id, worktree, time_updated FROM project WHERE id != 'global' AND worktree IS NOT NULL AND worktree != ''",
        )
        .all()
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/**
 * Turn the raw `/move-session` argument into an absolute directory.
 *
 * Supported forms:
 *   /abs/path, ~/path, ./relative, ../relative
 *   here | current dir | this folder   -> the session's current directory
 *   home | my home | ~                 -> $HOME
 *   my projects | projects folder      -> first of ~/Projects, ~/projects, ...
 *   bare project name                  -> basename of a known project worktree
 */
function resolveTarget(raw, baseDir) {
  let target = String(raw ?? "").trim()
  target = target.replace(/^["'`]+|["'`]+$/g, "").trim()
  target = target.replace(/^(?:to|into|at)\s+/i, "").trim()

  if (!target) throw new Error("ERR: usage /move-session <dir>")

  const lower = target.toLowerCase()

  if (["here", "current dir", "current directory", "this folder", "current folder", "."].includes(lower)) {
    return baseDir
  }
  if (["home", "my home", "~"].includes(lower)) {
    return os.homedir()
  }
  if (["my projects", "projects", "projects folder", "my projects folder"].includes(lower)) {
    for (const name of ["Projects", "projects", "code", "src", "dev"]) {
      const candidate = path.join(os.homedir(), name)
      if (isDirectory(candidate)) return candidate
    }
    throw new Error(`ERR: cannot resolve "${raw}" to a directory`)
  }

  if (target === "~") return os.homedir()
  if (target.startsWith("~/")) return path.join(os.homedir(), target.slice(2))
  if (path.isAbsolute(target)) return path.normalize(target)
  if (target.startsWith(".") || target.includes("/") || target.includes(path.sep)) {
    return path.resolve(baseDir, target)
  }

  // A bare word: match the basename of a known project's worktree.
  const name = lower
  const matches = knownProjects()
    .filter((project) => path.basename(project.worktree).toLowerCase() === name)
    .sort(
      (a, b) =>
        commonPrefixLength(b.worktree, baseDir) - commonPrefixLength(a.worktree, baseDir) ||
        (b.time_updated ?? 0) - (a.time_updated ?? 0),
    )

  if (matches.length > 0) return matches[0].worktree

  // Last resort: treat it as a relative path.
  const relative = path.resolve(baseDir, target)
  if (isDirectory(relative)) return relative

  throw new Error(`ERR: cannot resolve "${raw}" to a directory`)
}

export default {
  id: "opencode-move-session.move",

  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "move_session",
        description:
          "Move the current opencode session (and any child subagent sessions) to another project directory. Used by the /move-session command.",
        input: {
          type: "object",
          properties: {
            target: {
              type: "string",
              description:
                "Destination: an absolute or relative path, a ~/path, a known project name, or a phrase like 'here' or 'my projects'. Pass the user's argument unchanged.",
            },
          },
          required: ["target"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const current = await ctx.session.get({ sessionID: context.sessionID })
          const rootID = current.parentID ?? current.parent_id ?? context.sessionID
          const root =
            rootID === context.sessionID ? current : await ctx.session.get({ sessionID: rootID })

          const baseDir = root.location?.directory ?? root.directory ?? process.cwd()
          const target = resolveTarget(input.target, baseDir)

          if (!isDirectory(target)) throw new Error(`ERR: not a directory: ${target}`)

          const resolved = fs.realpathSync(target)
          const currentDir = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir
          if (path.resolve(currentDir) === path.resolve(resolved)) {
            return { content: "Already there." }
          }

          // Queue deferred chat cleanup. The command turn is removed on the
          // next opencode launch so the move leaves no trace in history.
          // Append only after the move succeeds, so a failed move does not
          // delete the error turn.
          const movedAt = Date.now()
          await ctx.session.move({ sessionID: rootID, directory: resolved })
          await fs.promises.mkdir(DATA_DIR, { recursive: true })
          await fs.promises.appendFile(
            PENDING,
            JSON.stringify({
              sessionID: rootID,
              subagentID: rootID === context.sessionID ? undefined : context.sessionID,
              movedAt,
            }) + "\n",
          )

          return {
            content: `Moved to ${resolved}. Chat will tidy up next time you open opencode.`,
          }
        },
      })
    })
  },
}

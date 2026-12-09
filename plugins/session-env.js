/**
 * V2 environment helper for shell commands.
 *
 * V1 exposed a `shell.env` hook that received `{ sessionID, callID }`. V2
 * removed that hook and narrowed `shell.create.before` to:
 *
 *   { command, cwd, timeout, shell, env }
 *
 * There is no session context in the hook anymore, so a plugin cannot inject
 * OPENCODE_SESSION_ID itself. It does not need to: the V2 shell runtime sets
 * OPENCODE_SESSION_ID (and AGENT / OPENCODE) natively for every command it
 * spawns. This plugin only fills in the directory/worktree hints that are no
 * longer provided natively, deriving them from the command's working
 * directory.
 *
 * Note: `input.cwd` is the directory the command runs in. For the Bash tool
 * that defaults to the session's directory, but an explicit `workdir` makes it
 * something else. Treat these values as hints, not authoritative.
 */
import { execFileSync } from "node:child_process"

const worktreeCache = new Map()

function worktreeFor(directory) {
  if (worktreeCache.has(directory)) return worktreeCache.get(directory)

  let worktree = directory
  try {
    const top = execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim()
    if (top) worktree = top
  } catch {
    // Not a git repository (or git is unavailable): keep the directory.
  }

  worktreeCache.set(directory, worktree)
  return worktree
}

export default {
  id: "opencode-move-session.env",

  async setup(ctx) {
    await ctx.shell.hook("create.before", (input) => {
      if (input.env.OPENCODE_DIRECTORY === undefined) {
        input.env.OPENCODE_DIRECTORY = input.cwd
      }
      if (input.env.OPENCODE_WORKTREE === undefined) {
        input.env.OPENCODE_WORKTREE = worktreeFor(input.cwd)
      }
    })
  },
}

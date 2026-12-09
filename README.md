# opencode-move-session

A `/move-session` slash command for [opencode](https://opencode.ai) that
reassigns the current chat session to a different project directory — and
cleans up after itself so the move leaves no trace in your conversation.

```
/move-session ~/Projects/myrepo
/move-session to my projects
/move-session here
```

## V2

This branch targets opencode **v2** (`@opencode/plugin` 2.5.x). V1 plugins do
not run in V2: a V2 plugin default-exports a definition with an `id` and a
`setup(ctx)` function, and the server exposes a real session-move API.

The move itself no longer writes SQLite directly. It calls:

```ts
ctx.session.move({ sessionID, directory })
```

which resolves the destination project, rewrites the session's
`project`/`directory`/`path`, and recursively moves child (subagent) sessions.
Only the deferred chat cleanup still touches the database, because V2 does not
expose a message-delete API to plugins.

## What it does

opencode binds each session to a project (a `.git` ancestor + a row in
`opencode.db`). When you start a chat in `/tmp/scratch` and want it to live in
`~/Projects/myrepo`, there is no built-in slash command to move it — the
session list in `~/Projects/myrepo` will not show it because the project and
directory still point at `/tmp/scratch`.

This command:

1. Resolves the target deterministically in the plugin: absolute paths,
   `~/...`, relative paths, bare project names, `here`, `home`, and phrases
   like "my projects".
2. Calls `ctx.session.move`, which handles the project row, `directory`,
   `path`, and nested subagent sessions.
3. Schedules a deferred chat cleanup so the next time opencode launches, the
   `/move-session` turn is removed from history.

You see the "Moved to ..." reply in the current session. Restart, open the
session at the new place, and the move command itself is gone.

## How it's wired together

| File | Role |
|---|---|
| `plugins/move-session.js` | V2 plugin. Registers the `move_session` tool: resolves the target, schedules cleanup, and calls `ctx.session.move`. |
| `plugins/session-env.js` | V2 plugin. Fills in `OPENCODE_DIRECTORY` / `OPENCODE_WORKTREE` hints for shell commands. V2 already injects `OPENCODE_SESSION_ID` natively. |
| `plugins/move-session-auto-undo.js` | One-shot at opencode startup: reads `~/.local/share/opencode/move-session-pending.jsonl` and removes the queued move turn plus its subagent session. |
| `commands/move-session.md` | The `/move-session` slash command. Passes the raw argument to the `move_session` tool and echoes its result. |

## Install

### One-liner

```sh
curl -fsSL https://raw.githubusercontent.com/juampe/opencode-move-session/v2api/install.sh | bash
```

### Manual

```sh
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/commands
cp plugins/*.js   ~/.config/opencode/plugins/
cp commands/*.md  ~/.config/opencode/commands/
```

Then **restart opencode** so the plugins load. No npm dependencies are
required: the plugin files default-export `{ id, setup }` directly.

## Usage

```
/move-session <target>
```

`<target>` can be:

- An absolute path: `/Users/me/code/repo`
- A `~/...` path: `~/Projects/foo`
- A relative path: `../sibling`
- A bare project name that matches a known opencode project's basename
- A natural-language phrase: `to my projects`, `current dir`, `home`,
  `the foo repo`

The plugin resolves the phrase, performs the move, and replies on one line. On
the next opencode launch the move turn quietly disappears from the chat.

## How the target is resolved

Resolution happens in `plugins/move-session.js`, not in the LLM:

1. `here`, `current dir`, `this folder`, `.` → the session's current directory.
2. `home`, `my home`, `~` → `$HOME`.
3. `my projects`, `projects folder` → first existing of `~/Projects`,
   `~/projects`, `~/code`, `~/src`, `~/dev`.
4. `~/...` → expanded against `$HOME`.
5. Absolute or path-like (`./`, `../`, contains `/`) → resolved against the
   session's current directory.
6. A bare word → matched case-insensitively against the basename of every
   known project worktree. If several match, the one closest to the current
   directory wins, then the most recently updated.

## Caveats

- The cleanup writes directly to the opencode database via `bun:sqlite`. It
  respects `XDG_DATA_HOME` (falling back to `~/.local/share`). V2 stores
  history in `session_v2` / `session_message` / `session_part`; if a future
  migration changes that schema, the cleanup will need adjusting.
- V2 loads local plugins once per location. A move activates the destination
  location in the same process, so the cleanup is guarded to run only once per
  process (at startup). Without that guard the move turn would be deleted
  immediately instead of on the next launch.
- The plugin runs once at startup and claims the queue by truncating it. With
  several TUIs opening at once, duplicate processing is safe: DELETE on a
  missing row is a no-op.
- Existing TUI sessions cache their project assignment in memory. After a move
  you have to restart opencode (or switch sessions) for the live TUI to pick
  up the change.
- The cleanup stops at the next real `user` message, so anything you type
  after the move is preserved.

## Disable

To stop auto-cleaning the chat:
`rm ~/.config/opencode/plugins/move-session-auto-undo.js`. The slash command
itself keeps working; you would just remove the turn manually.

To remove entirely: delete the four installed files.

## License

MIT — see [LICENSE](./LICENSE).

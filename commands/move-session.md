---
description: Move the current session to a different project directory
---

Call the `move_session` tool exactly once with the raw argument below as `target`. Do not resolve it, expand `~`, quote it, or turn it into an absolute path — the tool handles all of that.

Argument: $ARGUMENTS

Pass the argument through unchanged. If it is empty, still call the tool with an empty string so it can report the usage error.

After the tool returns, reply with exactly the text it returned. No preamble, no markdown, no extra commentary. If the tool errors, reply with the error message verbatim.

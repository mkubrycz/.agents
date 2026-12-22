# Pi session transcript lookup

Use `PI_SESSION_FILE` for the active transcript when available.

Otherwise search recursively under `~/.pi/agent/sessions/`. The first JSONL record identifies the session and its `cwd`; match that `cwd` and the opening user prompt to the active workspace. Later `message` records contain the conversation.

Never read transcripts from unrelated workspaces.

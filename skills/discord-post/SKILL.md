---
name: discord-post
description: "Post a message or file to the user's Discord server through a channel webhook. Use when the user asks to post, send, or share something to Discord."
---

# Discord post

Post with `scripts/discord-post` from this skill's directory. Use its absolute path.

```sh
discord-post --username "<your harness name>" "message"          # to #general
discord-post --username "<your harness name>" --channel <name> --file shot.png "caption"  # another channel, with a file
printf '%s' "$TEXT" | discord-post --username "<your harness name>"  # long or multi-line text
```

- Post only what the user asked to share, in the channel they named, or `general` when they named none. One request is one post: re-run only after a failure that the script reported.
- Write for Discord: Markdown, short, no local file paths, no secrets or tokens.
- Set `--username` to your harness name, for example `Claude Code` or `Codex`, so the user can see which agent posted.
- Mentions like `@everyone` show as text and ping nobody. The script splits text over 2000 characters into several posts.
- After it prints `posted message <id>`, tell the user what you posted and where.

## Failures

- Exit 2 with "no webhook for channel": the URL lives outside this repo, in `~/.config/discord-webhooks/<channel>` (one line, `chmod 600`) or in env var `DISCORD_WEBHOOK_<CHANNEL>`. Ask the user for the webhook URL, save it there, and post again. Never put a webhook URL in a repo, a commit, or a post.
- "cannot reach Discord" inside a sandbox: request network access for the command and run it again.

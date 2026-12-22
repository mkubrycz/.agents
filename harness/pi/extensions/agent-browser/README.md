# pi agent-browser extension

A small pi extension that wraps the local [`agent-browser`](https://agent-browser.dev) CLI as a safe browser automation tool for public pages that do not require authorization.

## v1 shape

This first version intentionally uses a **CLI wrapper** instead of a deep SDK integration.

Why:

- `agent-browser` is currently packaged primarily as a CLI (`bin: agent-browser`)
- pi extensions are very good at wrapping CLI integrations quickly
- this keeps the proof-of-concept small, debuggable, and reload-friendly

## Files

- `index.ts` - extension entry point, tool registration, commands, session mapping
- `client.ts` - shared helper for invoking `agent-browser`, parsing JSON, and reading screenshots
- `SKILL.md` - workflow instructions exposed via `resources_discover`

## Requirements

Install agent-browser first:

```bash
npm install -g agent-browser
agent-browser install
agent-browser doctor
```

## What the tool exposes

Tool name: `agent_browser`

Supported actions:

- `open`
- `search_web`
- `snapshot`
- `click`
- `fill`
- `press`
- `wait_for`
- `back`
- `forward`
- `reload_page`
- `get_text`
- `get_page_text`
- `get_url`
- `get_title`
- `screenshot`
- `tab_list`
- `tab_new`
- `tab_switch`
- `tab_close`
- `close_session`

## Commands

- `/browser-status` - show resolved binary/config/session info
- `/browser-close` - close the mapped browser session

## Session mapping

Each pi session maps to a stable `agent-browser --session <id>` value.

By default this gives state across pi turns without exposing raw browser commands to the model.

The footer status only appears while the mapped `agent-browser` session is actually active.

## Purpose

`agent_browser` is intentionally scoped to **real-browser tasks**.

Use it when the task requires:

- navigation inside a browser session on public pages
- browser-based searching without login
- interaction with unauthenticated web UIs
- access to browser-rendered public pages
- tab management or browsing continuity
- screenshots or visual verification

Do not use it for Jira, BrowserStack, GitLab, or any service/account/admin/private page that requires login, SSO, tokens, cookies, or existing authenticated browser state. Use service-specific tools/APIs, `web_search`, `web_fetch`, or ask the user for another path instead.

Pi should decide how to use this tool from its own description and skill documentation.

## Safety defaults

The no-auth policy is instruction-level rather than domain-blocking: public pages on Jira/BrowserStack/GitLab-like domains may still be opened when no login or existing authenticated browser state is required.

Every invocation adds:

- `--json`
- `--content-boundaries`
- `--max-output 50000`

Optional domain allowlist support:

- `PI_AGENT_BROWSER_ALLOWED_DOMAINS`
- `--agent-browser-allowed-domains`

## Optional flags / env

- `PI_AGENT_BROWSER_BIN` or `--agent-browser-bin`
- `PI_AGENT_BROWSER_KEEP_SESSION=1` or `--agent-browser-keep-session`
- `PI_AGENT_BROWSER_PERSIST_STATE=1` or `--agent-browser-persist-state`
- `PI_AGENT_BROWSER_ALLOWED_DOMAINS=example.com,*.example.com` or `--agent-browser-allowed-domains`

`PI_AGENT_BROWSER_PERSIST_STATE` opts into also passing `--session-name <id>` so cookies/localStorage survive browser restarts.

## Manual smoke test idea

1. `/reload`
2. Ask pi to use `agent_browser` to open `https://example.com`
3. snapshot interactive elements
4. click the `Learn more` link via its ref
5. snapshot again
6. take a screenshot
7. close the browser session

Browser-search test:

1. ask pi to use `agent_browser` with `action=search_web`
2. snapshot the search results
3. click a result ref
4. use `get_title`, `get_url`, or `get_page_text` on the destination page

## Packaging

A local `package.json` manifest is now included so this extension can also be treated as a pi package.

Local install examples:

```bash
pi install ~/.pi/agent/extensions/agent-browser
# or just try it directly
pi -e ~/.pi/agent/extensions/agent-browser
```

Notes:

- it is still a local package, not an npm-published package
- because this directory already lives in `~/.pi/agent/extensions/`, pi will also auto-discover it globally

## V2 upgrade paths

- split `agent_browser` into dedicated tools if the model benefits from narrower schemas
- expose richer actions: annotated screenshots, URL/title reads, frames, and network inspection for public pages
- add an optional live preview using agent-browser streaming plus pi custom UI
- optionally load agent-browser's own bundled skills dynamically instead of maintaining a local mini-skill

If anything explodes, at least it will do so in a surprisingly well-structured directory.

---
name: agent-browser
description: >-
  Use this skill when pi should automate a public, unauthenticated web page via the local
  agent-browser CLI. Do not use it for Jira, BrowserStack, GitLab, or any service/account/admin/private
  page that requires login or existing authenticated browser state. It teaches the safe browser
  workflow: open a page, snapshot interactive elements, act using @eN refs from the latest snapshot,
  wait for async changes, re-snapshot after the DOM changes, and use screenshots for visual confirmation.
---

# Agent Browser Workflow

Use the `agent_browser` tool only for tasks that require a real browser session on public pages that do not require authorization.

## Purpose

Use this tool when you need to:

- navigate public pages in a real browser
- search from within a browser session without logging in
- operate unauthenticated interactive web UIs
- inspect browser-rendered public content
- manage tabs and browsing state for public pages
- take screenshots for visual verification

Do **not** use `agent_browser` for Jira, BrowserStack, GitLab, or any service/account/admin/private page that requires login, SSO, tokens, cookies, or existing authenticated browser state. Use service-specific tools/APIs, `web_search`, `web_fetch`, local files, or ask the user for another path instead.

## Authorization boundary

- If the page needs login, do not open it with `agent_browser`.
- If the user asks for Jira, BrowserStack, GitLab, or another authenticated service, do not try the browser first.
- If you discover a login wall mid-task, stop using `agent_browser` for that target and switch to a non-browser option.

## Preferred loop

1. `action=open` with the target URL, or `action=search_web` for browser-based searching.
2. `action=snapshot` to get the latest interactive tree and refs.
3. Use `action=click`, `action=fill`, or `action=get_text` with refs like `@e2` from that latest snapshot.
4. If the page may change asynchronously, use `action=wait_for`.
5. Re-run `action=snapshot` after clicks, fills, key presses, back/forward/reload, or waits that may change the page.
6. Use `action=get_page_text`, `action=get_title`, or `action=get_url` to inspect the current page.
7. Use `action=screenshot` when a visual check is useful.
8. Use `action=close_session` when the task is done or the user wants the browser closed.

## Ref discipline

- Prefer refs like `@e2` over brittle selectors whenever possible.
- Refs come from the latest snapshot only. If the page changes, assume old refs may be stale.
- If a ref stops working, snapshot again instead of guessing.

## Waiting

Use exactly one wait condition with `action=wait_for`:

- `milliseconds`
- `selector`
- `text`
- `urlPattern`
- `loadState`

## Browser-based search

- Use `action=search_web` with a plain query.
- Optionally add `site` to narrow results, for example `docs.github.com`.
- Default engine is DuckDuckGo; other engines can be selected with `searchEngine`.
- After loading results, run `action=snapshot`, then click result refs from the latest snapshot.
- After navigation, use `action=back` to return to results if needed, then snapshot again.

## Tabs

Use:

- `action=tab_list`
- `action=tab_new`
- `action=tab_switch`
- `action=tab_close`

Prefer switching by `tabId` from `tab_list` output.

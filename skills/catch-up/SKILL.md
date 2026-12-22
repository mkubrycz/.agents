---
name: catch-up
description: "Trigger when the user says 'catch up', 'catch me up', or 'what did I miss?' about this thread. Read-only recap of the thread's work, current state, and recommended next steps."
---

# Catch Up

Get the user back into flow on this thread with minimal cognitive load, so they can understand where things stand and make the next call from your reply alone.

Keep this turn **read-only**: gather facts (including `git fetch` and live GitHub checks) and recommend, while leaving code edits, rebases, pushes, PR/issue closes, comments, cleanup, and thread settling to the user.

## 1. Check scope and live state

- **Scope:** Cover the whole thread by default. Narrow to a shorter window (such as since the user's last message) only when they ask for one.
- **Live state:** Check the current state of any PR, issue, CI run, review, or running subagent this thread touched.
- **Relevance check (for code/PR threads):** Fetch `origin` and check against live GitHub and the default branch whether the work is still needed — already merged or closed, fixed or obsoleted on the default branch, superseded by a teammate's PR, or conceptually conflicted with recent base-branch changes.

## 2. Write the catch-up

Use plain English, short sentences, and human-recognizable names — like one person catching up another. Say what changed for the user, not diff or commit play-by-play. Omit hashes, file paths, commands, build numbers, and test counts unless needed to act.

Format for a 15-second scan:

- **What this is:** One sentence on the goal or problem and why it still matters (or why it now looks obsolete).
- **Where it's at:** What is built or decided, links to PRs/issues, live CI/review/agent status, and any branch/relevance findings. Note anything still running or unchecked.
- **What's left:** 1–3 bullets on real blockers, remaining work, or open decisions. Distinguish work you can still do yourself from calls only the user can make.
- **Next step:** Your recommendation first, followed by any concrete call waiting on the user. Make each call decision-ready: state your pick, the evidence behind it, and the risk (for a choice between options, give each option's gain and cost; if recommending dropping the thread, state why and what cleanup you would do if approved).

## Visuals (only when clearer than text)

- Embed existing screenshots or videos inline for visible changes; note when a visible change has none yet.
- Add a small Mermaid diagram or `html_render` chart when structure beats prose — how pieces connect, a PR stack, a before/after, or options side by side. Skip visuals for status lists or action items, and avoid repeating the same fact in both diagram and prose.
- Keep each diagram tiny: at most ~6 nodes with short plain labels. Only visualize facts you verified.

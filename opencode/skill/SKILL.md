---
name: code-review-loop
description: >-
  Run the local review orchestrator over your current git changes before
  finishing a coding task. Use whenever you are about to wrap up edits, want a
  meticulous read-only review of uncommitted changes, or need to re-review after
  addressing findings. Provides the `request_review` and `reset_review_context`
  MCP tools on the `review` server.
---

# Code review loop

A local review orchestrator is available via the `review` MCP server. It runs
one of the supported reviewers (Codex / Claude / Gemini CLI) as a meticulous
read-only reviewer over your current git changes and either approves them or
returns a structured list of issues.

## Calling the tools

Both tools require a `cwd` input — pass the **current working directory of this
session** (the absolute path you'd see from `pwd`). The server uses `cwd` to
resolve the repo root and the active branch.

- `request_review({ cwd, extra_instructions?, force?, provider? })` — run a
  review now. Optional inputs:
  - `force: true` bypasses the server's cache (NO_CHANGES / NO_PROGRESS /
    CODEX_ERROR_CACHED / fast path) AND the safety caps (MAX_BLOCKS,
    MAX_CODEX_ROUNDS) for this one call. Use it when the user explicitly asks
    for a re-review or when you've changed review-relevant config
    (`.review-orchestrator.json`, ignore paths).
  - `provider: "codex" | "claude" | "klaude" | "gemini" | "opencode"` overrides the
    configured reviewer for this one call. The next review reverts to the
    server default.
- `reset_review_context({ cwd })` — clear the retry counter and prior-findings
  cache for this repo+branch. Call this when starting a fresh, unrelated coding
  task.

## How to use it

- Before declaring a coding task complete, call `request_review`. Address every
  **blocking** finding (`severity: blocker` or `major`), then call
  `request_review` again. `minor` and `nit` findings are informational — fix
  them if quick, ignore otherwise. Repeat until the tool returns `GOOD_TO_GO`.
- The `review-orchestrator` plugin also reviews automatically every time a turn
  ends, so you don't have to remember to call it. When that automatic review
  finds blocking issues it arrives as a new user turn containing the findings —
  treat it as the review speaking, address the listed issues, and finish again.
  Calling `request_review` explicitly mid-task is still cheaper than
  discovering issues at the end of a long edit session.
- **The automatic review needs a long-lived server** (the TUI, or
  `opencode serve`). Under headless `opencode run` the process exits as soon as
  the turn ends and takes the in-flight review with it, so there you must call
  `request_review` yourself before reporting a task complete.
- If the tool returns `NO_PROGRESS_WITH_OPEN_ISSUES`, the previous findings are
  still unresolved — actually edit code to address them before retrying.
- If the tool returns `ESCALATE`, stop work and surface the situation to the
  user. Do not attempt to bypass the review loop.

## What the reviewer sees

- `git diff HEAD` plus untracked, non-ignored files in the repo at `cwd`.
- The findings it produced on the previous round (if any), so it can verify each
  is resolved instead of re-flagging from scratch.
- The repo must be a git repository. If it isn't, the tool returns `ESCALATE` —
  run `git init` or move into a repo before retrying.

## Result shapes

- `GOOD_TO_GO` — no findings; safe to finish the task.
- `GOOD_TO_GO_WITH_NOTES` — only non-blocking findings (`minor`, `nit`). Safe to
  finish; consider the notes for follow-up.
- `ISSUES` — at least one **blocking** finding (`blocker` or `major`). Each
  finding has `file`, `line`, `severity`, `category`, `message`, optional
  `suggestion`. Address every blocking finding before retrying.
- `NO_CHANGES` — nothing changed since the last review; treat as `GOOD_TO_GO`.
- `NO_PROGRESS_WITH_OPEN_ISSUES` — payload identical to the previous review but
  blocking findings still open. Actually edit code before retrying.
- `ESCALATE` — the loop hit its retry cap, the repo is not reviewable, or a
  fatal error occurred. Stop and involve the user.

## Other things to know

- A localhost dashboard runs at **http://127.0.0.1:7777/** with a live in-flight
  panel, request-mix and time-by-result pie charts, the full archive of past
  reviews, a provider switcher, and a per-context Reset button. No auth needed —
  it's loopback-only.
- The same plugin notifies the server after every `write` / `edit` / `patch` /
  `bash` call, so the next review's "anything actually changed?"
  short-circuit is fast and accurate. No special handling required; it's
  transparent.
- The plugin registers the `review` MCP server itself at startup. If the tools
  are missing, the orchestrator isn't installed for opencode (rerun
  `install.sh --opencode`) or the daemon isn't running. Config changes need an
  opencode restart — it loads config once at startup.
- Environment switches, set when launching opencode: `REVIEW_ORCH_SKIP=1`
  disables the plugin entirely; `REVIEW_ORCH_OPENCODE_PASSIVE=1` keeps the
  automatic review but reports findings as a toast instead of continuing the
  session with them.
- Convenience scripts (in the orchestrator repo's `scripts/`):
  - `setprovider.sh <codex|claude|klaude|gemini|opencode>` — server-wide reviewer switch.
  - `reset-review.sh [path]` — clear loop counters for a repo+branch.
  - `replay-review.sh` — re-fire the last hook payload at the server for
    debugging.

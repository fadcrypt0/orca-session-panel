# Changelog

Every version is a git tag: `orca plugin install fadcrypt0/orca-session-panel@<tag>`.

## v0.2.1

- Context window as Claude Code reports it (the auto-compact window: 400K by default on 1M models), read from its settings and model catalog.
- "Autocompact at" in the panel, like Claude Desktop: options follow the model's limit, so new models work without an update. For GPT it applies to new chats.
- The context no longer drops to 0 when Claude hits a usage limit.
- Free space ends where the agent compacts, with an "Autocompact buffer" row like Claude Code's `/context`: 33K for Claude, 90% of the window for GPT (as Codex does).
- Opus 4.6 and Sonnet 4.6 show 200K unless run as `[1m]`; Haiku 4.5 and `[1m]` models left on auto show no buffer, as `/context` does.

## v0.2.0

First public release.

- Context usage with a breakdown, the same for Claude Code and Codex.
- 5 hour and weekly limits per chat, kept across restarts.
- The agent's current plan, gone when the turn ends.
- Follows the open chat of the focused workspace. Status bar and Resources tab.
- English and Russian. Windows, macOS and Linux.

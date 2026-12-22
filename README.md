<p align="center">
  <img src="assets/banner.png" alt="Session, an Orca plugin: context, limits and the agent's plan for the open chat" width="100%">
</p>

<p align="center">
  <a href="#install"><img src="assets/badges.png" alt="Install: orca plugin · version 0.2.2 · Claude Code and Codex · no tokens spent" width="603"></a>
</p>

<p align="center">
  <img src="assets/showcase.png" alt="Session panel with demo data: plan, context, limits, resources and the status bar" width="100%">
</p>

## Install

Ask your agent in [Orca](https://github.com/stablyai/orca):

> Install the Orca plugin fadcrypt0/orca-session-panel

Or run `orca plugin install fadcrypt0/orca-session-panel`. Orca shows the access it needs and asks you to approve. Orca 1.4.300+, Windows, macOS and Linux. Update: `orca plugin update --all`.

Agents: run it with `--json`. Exit code 3 means approval is needed: show the user the listed access and add `--approve <fingerprint>` only after they agree.

## What it shows

| Part | For the open chat |
|:---|:---|
| Context | used and free, split into system, messages, replies, files, commands, search, images; the autocompact buffer; choose when it autocompacts |
| Limits | 5 hours and week: this chat, other chats on this computer, elsewhere |
| Plan | the agent's current tasks, gone when the turn ends |
| Resources | memory and CPU of Orca, agents and terminals |
| Status bar | context and limit shares |

Works the same for Claude Code and Codex. English and Russian.

## Privacy

Reads local chat history, Claude Code's list of open chats, Orca's limit readings and Orca's memory diagnostics. Saves only numbers per chat under a hashed id and the "Autocompact at" sizes chosen before. Changing "Autocompact at" writes one value, as `/autocompact` does: `autoCompactWindow` in Claude's settings.json or `model_context_window` in Codex's config.toml. No network, no model calls, no tokens. Limit shares per chat are estimates; totals and reset times come from the provider.

## Development

`orca plugin test .`, `orca plugin validate .` and `node scripts/check-public.mjs` before every push. Screenshots only with demo data.

<sub>tool by fadcrypto</sub>

# AGENTS.md

## If you were asked to install duet

Follow [docs/AGENT_START.md](docs/AGENT_START.md). Ask the user before changing their config, and
finish with `node bin/duet.js verify`.

## If you are working on duet itself

- Node.js 22.13+, ES modules, no build step. Dependencies: the MCP SDK, `smol-toml`, `zod`.
- `npm test` runs everything against a temporary HOME with fake `codex`, `agy`, `claude`, `cage`, trap
  binaries and a fake Antigravity app server. It never touches the real `~/.codex`, `~/.gemini`, `~/.claude.json`,
  `~/.claude-cage` or `~/.duet`.
- Where things are:
  - `src/mcp.js`: the MCP tools each side gets; `src/tasks.js`: handing tasks over, follow-ups, the round limit.
  - `src/codex.js`, `src/codex-appserver.js`: running a task in Codex through `codex app-server`.
  - `src/agy.js`, `src/ag-app.js`: running a task in the Antigravity app (or the `agy` CLI).
  - `src/claude.js`: running a task in Claude Code (native `claude -p` or isolated Cage). `src/agents.js`: which agents exist and which are set up.
  - `src/claude-policy.js`, `src/state.js`: user-level Claude runtime policy (`native` | `cage` | `off`), Antigravity Claude gating, and runtime isolation invariants.
  - `src/cage.js`, `src/cage-plugin.js`, `src/cage-mcp.js`: Claude Cage (0.2.8+) read-only pre-flight and immutable identity pinning, managed host plugin preview/install/remove, and the restricted project-scoped `cage-mcp` server.
  - `src/cage-binding.js`: how a Cage project is recognized again (its ID, or the shared folder itself), used by both `src/cage.js` and `src/cage-mcp.js`.
  - `src/setup.js`, `src/codex-config.js`, `src/legacy.js`: install / uninstall, and moving over from cxag.
  - `src/check.js`: acceptance checks run in Codex's sandbox. `src/usage.js`: token usage and per-runtime/per-account limits.
  - `src/sync.js`: config sync. `src/status.js`: `duet status [--no-probe]`. `src/verify.js`: `duet verify`.
  - `src/mcp-shim.js`: the server the apps keep running; it runs every call in a fresh worker with the current
    code and watches `state.json` for live tool reloads. Keep it small and free of duet imports. Changing it needs the apps to restart duet: bump `SHIM_VERSION`.
  - `src/update.js`: `duet update`.
  - `scripts/privacy-audit.mjs`: the privacy check (part of `npm test`). `scripts/verify-clean-install.mjs`: `npm run clean-install`.
- When behavior changes, update both `README.md` (English) and `README.zh-CN.md` (Chinese), add it to
  `CHANGELOG.md`, and update `docs/AGENT_START.md` if installing changes.
- Before pushing: `npm test` (it includes the privacy check) and `npm run clean-install`.

# AGENTS.md

## If you were asked to install duet

Follow [docs/AGENT_START.md](docs/AGENT_START.md). Ask the user before changing their config, and
finish with `node bin/duet.js verify`.

## If you are working on duet itself

- Node.js 22.13+, ES modules, no build step. Dependencies: the MCP SDK, `smol-toml`, `zod`.
- `npm test` runs everything against a temporary HOME with fake `codex`, `agy` and a fake Antigravity
  app server. It never touches the real `~/.codex`, `~/.gemini` or `~/.duet`.
- Where things are:
  - `src/mcp.js`: the MCP tools each side gets; `src/tasks.js`: handing tasks over, follow-ups, the round limit.
  - `src/codex.js`, `src/codex-appserver.js`: running a task in Codex through `codex app-server`.
  - `src/agy.js`, `src/ag-app.js`: running a task in the Antigravity app (or the `agy` CLI).
  - `src/setup.js`, `src/codex-config.js`, `src/legacy.js`: install / uninstall, and moving over from cxag.
  - `src/sync.js`: config sync. `src/verify.js`: `duet verify`.
- When behavior changes, update both `README.md` (English) and `README.zh-CN.md` (Chinese), and
  `docs/AGENT_START.md` if installing changes.

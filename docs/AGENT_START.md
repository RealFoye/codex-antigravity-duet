# Installing duet: a guide for AI agents

You are an AI agent (Codex, Antigravity, Claude Code, …) and a user asked you to install
[codex-antigravity-duet](https://github.com/RealFoye/codex-antigravity-duet). Follow these phases in order.

duet connects OpenAI Codex, Google Antigravity and Claude Code (any two, or all three): each can hand
tasks to the others, review their work, and handed-over conversations show up in the other's app. It is a
Node.js MCP server that `install` adds to each agent's config.

**Never skip phase 1.** `install` changes the user's Codex, Antigravity and Claude Code config, so the user decides first.

---

## Phase 1: look, then ask (change nothing yet)

Look at the machine; these commands change nothing:

**macOS / Linux:**

```bash
node --version                        # needs 22.13 or newer
command -v codex; ls /Applications | grep -i -E "codex|chatgpt|antigravity"
command -v agy                        # Antigravity's CLI; optional
command -v claude                     # native Claude Code (do not invoke if the user prefers Cage/off)
command -v cage                       # Claude Cage (optional isolated Linux environment)
ls ~/.cxag 2>/dev/null                # an old install under duet's old name, cxag
```

**Windows (PowerShell):**

```powershell
node --version                        # needs 22.13 or newer
where.exe codex claude agy cage 2>$null
Get-ChildItem "$env:USERPROFILE\.codex", "$env:USERPROFILE\.gemini", "$env:USERPROFILE\.claude-cage", "$env:USERPROFILE\.cxag" -ErrorAction SilentlyContinue
```

> **Windows note (self-discovery on the user's machine):** Duet's Windows compatibility is verified in `windows-latest` CI, while real Windows desktop client install paths vary across setups (`%USERPROFILE%\.local\bin`, `%APPDATA%\npm`, `%LOCALAPPDATA%\Programs`, `%ProgramFiles%`, or custom folders). If a CLI, desktop app, Antigravity daemon directory, or Cage config is not found at the default path on this Windows PC, **inspect the user's own computer** to locate the real executable/folder and handle it on the spot (using `DUET_CODEX_BIN`, `DUET_AGY_BIN`, `DUET_CLAUDE_BIN`, `DUET_CAGE_BIN`, `DUET_AG_DAEMON_DIR`, or `CLAUDE_CAGE_CONFIG` as needed, after confirming with the user). Never invoke native `claude` if the user chose `cage` or `off`, or before they have chosen a Claude runtime.

Then ask the user, in one message, in their language:

1. **Which agents do they use?** Codex (the app or the CLI), Antigravity (the app, or its `agy` CLI) and
   Claude Code. duet connects any two of them, or all three; install only the ones they
   use (`--agents codex,claude` and so on). If they use Claude Code, also ask **where Claude Code should run**:
   - **Native (`native`)** — native Claude Code on this computer (no Cage needed);
   - **Cage (`cage`)** — isolated Claude Cage (0.2.8+) environment (only accesses authorized shared projects; never runs host `claude` or Antigravity Claude models);
   - **Off (`off`)** — do not enable Claude for now (other agents continue working independently).
   Detected binaries are for reference only — never guess when both native Claude and Cage are present, and never auto-install or sign in for the user.
2. **Is it OK to change these?** Tell them exactly what `install` does:
   - adds a marked `[mcp_servers.duet]` block to `~/.codex/config.toml` (backed up first, nothing else in the file changes);
   - adds a marked rule block to `~/.codex/AGENTS.md` (their own text stays);
   - creates the Antigravity plugin folder `~/.gemini/config/plugins/duet/`;
   - if Claude runtime is `native`: adds the duet MCP server to Claude Code with `claude mcp add-json -s user duet …` (in `~/.claude.json`; their `CLAUDE.md` is not touched);
   - if Claude runtime is `cage`: never touches host `claude` or `~/.claude.json`; after previewing with `node bin/duet.js cage-plugin preview`, installs the restricted Cage host plugin into `~/.claude-cage/plugins/duet-host-bridge/` only with user confirmation;
   - keeps its own data in `~/.duet/`.
   Everything can be removed with `node bin/duet.js uninstall`.
3. **Where should the duet folder live?** Both apps run duet from this folder, so it must stay where
   it is. Suggest `~/codex-antigravity-duet`; never a temporary folder.
4. **Optional, default no:** sync their MCP servers, skills and rules between Codex and Antigravity?
   (A preview comes first; nothing is written without a second OK.)
5. **How tight is their quota?** Which plans they have (e.g. ChatGPT Plus or Pro, Google AI Pro or Ultra),
   and whether they often run out. Tell them, in short, what the README's "Models and quotas" section says:
   agents re-send the whole conversation on every step, so the most capable model at the highest thinking
   level can use a large part of a limit in one task; routine handed-over work usually needs a fast model at
   low or medium. They pick models at the first handoff. If they use Antigravity, did **not** pick Claude
   runtime `cage` or `off`, and their Gemini quota tends to run out, offer to set a Claude model in Antigravity
   as the fallback after installing (`node bin/duet.js model --for antigravity <model> --fallback <claude model>`).

If `~/.cxag` exists, also tell them: duet used to be called cxag, and `install` moves that setup over
(tasks, chosen models, round limit), replacing cxag's config blocks. `~/.cxag` itself is kept.

**Wait for the answers.** Then go on.

---

## Phase 2: install

```bash
git clone https://github.com/RealFoye/codex-antigravity-duet.git <the folder the user chose>
cd <that folder>
npm install
# Native Claude Code example:
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime native
# Or isolated Claude Cage example (also preview and confirm the host plugin):
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime cage
node bin/duet.js cage-plugin preview
node bin/duet.js cage-plugin install --yes
# Or without Claude:
node bin/duet.js install --agents codex,antigravity --claude-runtime off
```

- `npm install` succeeds without errors (warnings about funding or audits are fine).
- `install` prints one line per change, e.g. `Codex config: duet block now has duet`, and ends with `Done.`
  If it stops with `config.toml already defines [mcp_servers.duet] outside duet's block`, ask the user
  what that server is before touching it.

Only if the user wanted config sync:

```bash
node bin/duet.js sync               # preview only; show the user what it would write
node bin/duet.js sync --apply       # only after the user OKs that preview
```

---

## Phase 3: verify

```bash
node bin/duet.js verify
```

It starts duet as each selected app will and checks the tools for its peers. For example, an
Antigravity + Claude Code setup should pass without installing Codex. No model is called and no
tokens are used. It ends with
`Result: PASS` or `Result: FAIL`. Each problem line has a `Fix:` line. Fix FAIL lines and run it again
until it passes. WARN lines do not block; tell the user about them.

Common results:

| Line | What to do |
| --- | --- |
| `FAIL Node.js … too old` | Install Node.js 22.13 or newer, then run `install` again so the apps use it |
| `FAIL Codex …` | Codex is not found. Install it, or locate it on the user's computer (on Windows check `%APPDATA%\npm\codex.cmd`, `%LOCALAPPDATA%\Programs`, or `where.exe codex`), set `DUET_CODEX_BIN`, and run `install` again |
| `FAIL … points to … which does not exist` | The duet folder moved. Run `node bin/duet.js install` from where it is now |
| `FAIL Claude Code: runtime` | No explicit Claude runtime is saved yet (or a legacy trace needs confirmation). Ask the user and run `node bin/duet.js claude-runtime native\|cage\|off --yes` |
| `FAIL Claude Code …` | In `native` mode, the `claude` command was not found: install Claude Code, locate it on the user's machine (`DUET_CLAUDE_BIN`), switch to Cage (`claude-runtime cage --yes`), or leave Claude out with `--agents` |
| `FAIL/WARN Claude Code: Cage` | Cage is not installed, locked (`account_locked`), or stopped: unlock or run `cage start` (on Windows check `where.exe cage` / `%LOCALAPPDATA%\Programs\Cage` / `%ProgramFiles%\Cage` and set `DUET_CAGE_BIN` if needed; never fall back to native `claude`) |
| `WARN Claude Code: Cage host plugin: not installed` | Cage → host delegation is inactive until installed: show `node bin/duet.js cage-plugin preview` and run `install --yes` only after user OK |
| `WARN … restart duet` | An app is running an older duet shim: open a new Codex/Claude session or restart duet in Antigravity's MCP servers |
| `WARN Antigravity app: not running` | Fine for now; tasks for Antigravity show up in the app only while it is open |
| `FAIL/WARN Antigravity app … local interface does not answer` | Ask the user to restart the Antigravity app; if it persists, tasks for Antigravity fall back to the `agy` CLI |
| `WARN Old cxag setup` | Run `node bin/duet.js install` again; it moves cxag over |

---

## Phase 4: report to the user

Tell them, briefly:

- where duet is installed, and that `verify` passed (or what is left);
- what changed in their config, and where the backup of `config.toml` is (`~/.duet/backups/`);
- **what they must do now**: give only the steps for the clients they chose. Open a new Codex
  conversation, start a new Claude Code session (in `native` mode) or enable the `duet-host-bridge`
  plugin in Cage and open an authorized project (in `cage` mode), or reload duet in Antigravity if `verify` requests it;
- **the first thing to try**: use the example `verify` gave for the chosen pair, e.g. in Antigravity,
  "Ask Codex what this project does" (or for Cage, inside an authorized shared project). The first handoff lists the other side's models;
- that after 5 rounds of back-and-forth the agents stop and ask them (`node bin/duet.js rounds <N>` changes it);
- if Claude is set up in **`native`** mode: "Claude" can run in native Claude Code (their Claude plan) or, from Codex, as a Claude model in Antigravity (Antigravity's quota); the first time, they choose. Native Claude Code sessions duet starts are not listed in the Claude app by themselves; the result gives `claude --desktop --resume <id>` to open one there;
- if Claude is set up in **`cage`** mode: tasks only run inside authorized shared projects with a Claude Code-ready account in Cage (pin with `node bin/duet.js claude-runtime cage --cage-account <name-or-id> --yes` if multiple accounts are enabled); Antigravity Claude models are blocked while non-Claude Antigravity models work as usual; Cage → host calls are read-only by default (same-project sessions share read access, while follow-up/cancel require the originator's `control_token`); `isolate: true` toward Cage Claude is disabled in Phase 1; do not tell the user to run native host `claude --resume`;
- how to watch usage: every result shows its tokens (and for Codex/Claude how much of their limits it used); at 90% duet stops and asks; `node bin/duet.js status` (or `--no-probe` to skip external CLI/app checks) shows current status and quotas;
- how to remove it: `node bin/duet.js uninstall` (and `node bin/duet.js cage-plugin remove` if the Cage host plugin was installed).

---

## Rules for you, the installing agent

- Do not edit `~/.codex/config.toml`, `~/.codex/AGENTS.md` or the Antigravity plugin by hand; `install`
  and `uninstall` keep them consistent and backed up.
- When the user chose `cage` or `off` (or before they have explicitly chosen a Claude runtime), never invoke native host `claude` or touch `~/.claude.json`.
- Never install `~/.claude-cage/plugins/duet-host-bridge/` without first showing `node bin/duet.js cage-plugin preview` and getting user OK; never auto-share host directories into Cage on the user's behalf.
- On Windows, if any CLI, desktop app, or config folder lives in a non-default location on the user's PC, locate it on their machine and configure the corresponding `DUET_*` / `CLAUDE_CAGE_CONFIG` setting (with the user's OK) instead of assuming macOS paths.
- Do not run `sync --apply` without showing the preview and getting the user's OK.
- Do not delete `~/.cxag`: isolated tasks may still have unapplied changes there. The user decides.
- Do not start a real handoff to test the install: it uses the user's model quota. `verify` is enough.

## Updating later

```bash
cd <the duet folder>
node bin/duet.js update --check   # what is new
node bin/duet.js update           # pull, install, verify
```

Most updates apply on the next duet call without a restart. Tell the user to restart only if `verify` asks
for it (for example once when upgrading to shim 3 in 0.9.0 from an older shim). If upgrading from `<= 0.8.1`
with legacy Claude traces and no saved `claudeCode.runtime`, `install` will pause and ask for an explicit
`node bin/duet.js claude-runtime native|cage|off --yes` choice rather than guessing.

**English** | [简体中文](README.zh-CN.md)

[![tests](https://github.com/RealFoye/codex-antigravity-duet/actions/workflows/test.yml/badge.svg)](https://github.com/RealFoye/codex-antigravity-duet/actions/workflows/test.yml)

# Duet: a Codex–Antigravity–Claude Code bridge

**Review a coding agent’s patch before it touches your checkout.** Duet connects Codex, Antigravity and Claude Code through a local MCP server. Use `isolate: true` to get a diff from a separate Git worktree, ask for changes, then apply the revision you want.

**[30-second demo · text version](docs/DEMO.md)** · Real MCP and Git, with a scripted offline worker instead of a live model.

![Duet review: reject “Buy now”, ask for “Review order” in the same worktree, then apply only that revision.](docs/assets/duet-review.gif)

## Try it in three steps

Use Node.js 22.13+, npm and Git (macOS, Linux, or Windows). The first two commands download the project and its dependencies. The demo itself runs offline in a temporary repo, without an agent account or changes to your agent settings.

```sh
git clone https://github.com/RealFoye/codex-antigravity-duet.git
cd codex-antigravity-duet && npm ci --ignore-scripts
node scripts/demo.mjs
```

Already have the dependencies? Run just the last line. The original button stays `Continue` through both reviews. Only `task_apply` changes it to `Review order`, leaving the change unstaged.

**For your own project:** [Connect your agents](#install-by-hand) · [Run a review loop](#delegate-review-redo) · [Check app and CLI limits](#good-to-know)

> Unofficial project, not affiliated with OpenAI, Google or Anthropic. Codex, Antigravity and Claude are their respective companies' products.

## What you can do

| Feature | What it does |
| --- | --- |
| **Antigravity → Codex** | Say "ask Codex to review …" in Antigravity. duet starts a Codex conversation in the background, and the result comes back to Antigravity on its own. |
| **Codex → Antigravity** | Ask Codex to hand a task to Antigravity. Duet returns the result to Codex whether the task ran in the app or via the CLI. |
| **Claude too: any two, or all three** | Set duet up for the agents you use: Codex + Antigravity, Codex + Claude Code, Antigravity + Claude Code, or all three. Each app only gets tools for the others that are set up. |
| **Claude runtime: native, Cage, or off** | Choose where Claude Code runs: native host Claude Code, an isolated Claude Cage (0.2.8+) Linux environment, or off. Changing it is user-level (`duet claude-runtime`) and never silently falls back across runtimes. |
| **Claude Code vs. Antigravity Claude models** | Running Claude Code (native or Cage) is separate from using a Claude model inside Antigravity as an independent provider on Antigravity's quota. In `cage` or `off` mode, Antigravity Claude models are blocked while non-Claude Antigravity models work as usual. |
| **Where to continue** | App-backed Codex and Antigravity tasks can appear in the receiving project. Antigravity CLI sessions do not appear in its desktop app. For Claude Code, use the resume command in the result. |
| **Multi-round discussion** | `task_followup` continues the same conversation; the other agent remembers what was said, so the two can argue and correct each other. |
| **One conversation per project** | Hand the same agent something else in the same project later, and it goes on in the conversation it already has there instead of opening another one. |
| **Round limit** | After 5 rounds in one conversation (configurable), duet stops and the agent must report to you and ask whether to go on; only your OK buys another 5 rounds. Two AIs cannot talk in circles until your tokens are gone. |
| **Acceptance checks** | Hand off with a test command (`npm test`, `pytest` …). When the work is done, duet runs it in Codex's sandbox and puts PASSED / FAILED and the output in the result, so the reviewer starts from evidence. |
| **Real usage and limits** | Every task shows the tokens it used, as Codex or Antigravity reports them, and how much of Codex's limits it took. Near a Codex limit duet stops, even mid-task, and asks you; it can continue by itself after the reset. Antigravity's quota is checked per model, with an optional fallback model (e.g. Claude when Gemini runs out). |
| **Delegate, review, redo** | One agent has the other write code in a separate git worktree and gets back the diff to review. Not good: send it back to redo in the same worktree and conversation. Good: one call brings it into the project. |
| **Model and thinking level** | The first handoff lists the other side's models and thinking levels for you to choose; the choice is remembered, and you can switch any time. |
| **Mailbox** | Short notes between the two agents, no task attached. |
| **Config sync** | MCP servers, skills and rule files (AGENTS.md / GEMINI.md) synced between the two, previewed before anything is written, fully undoable. |

Highlights:

- **Never touches your login**: Codex runs through the official `codex app-server` interface (the one the Codex app and the VS Code extension use). Antigravity runs through the local interface the app opens for its own client. That one is not publicly documented and may change when Antigravity updates; when it fails, or the app is closed, duet falls back to the official CLI `agy -p` (that conversation is then not shown in the app).
- **No approval clicking**: nobody is watching a handed-over task, so it never stops to wait for you:
  - Codex: read-only tasks run in the read-only sandbox, editing tasks in the workspace-write sandbox, with no approval prompts.
  - Antigravity, editing tasks: the app's "Auto" permission preset; Antigravity's own policy allows safe actions, and anything that would ask a human is declined automatically.
  - Antigravity, read-only tasks: every command asks first; duet approves only commands that just read (`ls`, `cat`, `grep`, `find`, `git log/diff/show` …) and declines the rest, and the result lists what was declined.
  - Codex no longer asks before each call to duet's tools.
- **Read-only by default**: the other agent changes files only when you said it may. Every task that changes files reports exactly which files and the diff (your own uncommitted changes are never counted as its work).
  - For read-only tasks, Duet sets `SHIFTNOTE_READ_ONLY=1` in the Codex, agy and native Claude Code child processes. Cage receives the flag through Claude Code's per-session settings. ShiftNote can then skip automatic checks and repository writes even when the hook event omits the access mode. The already-running Antigravity app uses its own permission preset and cannot inherit this per-task environment variable.
- **Tasks are not lost**: each task runs in its own background process and its result goes into a local database. An MCP call timing out, or the chat being closed, does not matter.
- **No ping-pong, no endless loops**:
  - A session that was handed a task cannot hand work on: in Codex, duet is switched off for it; in the Antigravity app, duet declines that conversation's calls to its tools. Even if you set duet to "always allow" in the app, duet recognizes calls coming from a conversation it started and refuses them.
  - One conversation goes at most 5 rounds (change it with `duet rounds <N>`), then stops: the agent must report to you, say why it has not converged, and ask; if you say go on, it can ask for 5 more rounds, quoting your words. Your own `duet followup` in the terminal is never limited.
  - When Codex reports that its 5-hour or weekly limit is 90% used (`DUET_QUOTA_STOP_PCT` changes it), duet stops handing work to Codex until you agree, also in the middle of a task, so the rest stays for you. See [Models and quotas](#models-and-quotas-read-this-first).
- **Handles mismatched versions and models**: picks the newest Codex on the machine (including the one inside the desktop app), so models the desktop app can use work here too.

## Install: hand it to your agent

Copy this to Codex, Antigravity, Claude Code, or any agent that can use a terminal:

> Install https://github.com/RealFoye/codex-antigravity-duet on this computer. Read its README.md and docs/AGENT_START.md first and follow them. Before changing any of my config, ask me the questions in AGENT_START.md and tell me exactly what will change; wait for my OK. If this is Windows and any CLI, app, or config path is in a non-default location on my computer, inspect my machine to locate and adapt it before verifying. When you are done, run `node bin/duet.js verify` and tell me the result.

The agent looks at your setup, asks you a few questions (which apps you use, whether it may change their config, where to keep duet), installs it, and runs `verify`, a self-check that starts duet the way each app will, without using any tokens. The steps it follows are in [docs/AGENT_START.md](docs/AGENT_START.md).

## Models and quotas: read this first

Every AI plan is different: some have plenty of quota, others run out fast. duet shows what each task uses and has brakes in place, but the models you choose decide most of the cost.

- **Why agents use so many tokens.** An agent calls its model once per step (read a file, run a command …), and every call sends the whole conversation so far again. A task with 25 model calls whose context grows to 150k tokens uses about 2.5 million input tokens. Most of that is cached (cheaper, and it counts less toward limits), but limits still move fast. A real case: one "review all 14 repositories" task with Codex's most capable model at the highest thinking level used 41% of a Plus plan's 5-hour limit in 5 minutes.
- **Choose models by the job.** Most capable model and highest thinking level: only for hard problems. For routine work handed over (reviewing a folder, small fixes, writing tests), a fast model at low or medium is usually enough. Switch any time ("switch Codex to gpt-6.2-sol, thinking medium").
- **Keep tasks small.** One goal per task, the right folder as `cwd`, no "look at everything" tasks: a big scope means many steps, and many tokens.
- **Watch the numbers.** Each result shows its tokens and, for Codex, how much of the limits it used. `duet status` shows Codex's limits and Antigravity's quota per model.
- **Brakes that are on by default.** At 90% of a Codex limit, duet stops handing work to Codex, also in the middle of a task (keeping what was done). A conversation stops after 5 rounds. A delegated agent cannot hand work on.
- **When a limit or quota is reached**, the agent asks you. You can have duet continue by itself once it resets (the task waits in the background; the computer has to stay on), switch to another model, or do it yourself.
- **Claude Code reports your Claude plan's limits** (5-hour and weekly), so they work like Codex's: shown per task, stop at 90%, continue after the reset. A new Claude Code session starts with about 38k tokens of context (its system prompt and tools) before doing anything.
- **Antigravity has its own quota per model, and Claude models too.** When Gemini is used up, Claude in Antigravity may still have quota. Set a fallback once and duet switches by itself, saying so in the result: `duet model --for antigravity gemini-4-neon-high --fallback claude-sonnet-5-5-medium`, or tell the agent "when Gemini runs out, use Claude Sonnet".
- **Codex's most capable models may have a separate limit** (Codex reports it as "premium"). When it is used up, a regular model may still work.

## Install by hand

Requires Node 22.13+ and at least two of: Codex (the CLI or Codex in ChatGPT.app), the Antigravity app, Claude Code (native `claude` CLI or Claude Cage 0.2.8+). Antigravity's official CLI `agy` is optional: it is used only when the app is not running. Supports macOS, Linux, and Windows (**Windows CI passes on `windows-latest`; real Windows desktop clients are pending hands-on verification** — if a CLI or app path differs on Windows, your installing agent can locate it on your machine following [docs/AGENT_START.md](docs/AGENT_START.md)).

1. Get duet and its dependencies. Keep the folder where it is: both apps run duet from it.

```bash
git clone https://github.com/RealFoye/codex-antigravity-duet.git
cd codex-antigravity-duet
npm install
```

2. (Optional) Install the Antigravity CLI as a fallback for when the app is closed:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

`agy` usually reuses the Antigravity app's sign-in; if a handoff says you need to sign in, run `agy` once in a terminal.

3. Install duet into the agents you use:

```bash
node bin/duet.js install                                                          # the agents found on this machine
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime native # native host Claude Code
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime cage   # isolated Claude Cage (0.2.8+)
node bin/duet.js install --agents codex,antigravity --claude-runtime off           # Codex + Antigravity only
```

If Claude Code or Claude Cage is detected on the machine, duet never assumes a runtime from binary presence or a legacy MCP trace alone — pass `--claude-runtime native|cage|off` (or run `node bin/duet.js claude-runtime [native|cage|off] --yes`) to confirm explicitly. Changing the runtime only affects new tasks; cross-environment follow-ups are rejected.

Running `install` again keeps your choice; `--agents` changes it. For each agent it sets up:

- Adds a marked `[mcp_servers.duet]` block at the end of `~/.codex/config.toml` (backed up to `~/.duet/backups/` first; your own content and comments are left alone), with `default_tools_approval_mode = "approve"`, so Codex does not ask before every duet call.
- Adds a marked rule block at the end of `~/.codex/AGENTS.md`: when the user mentions other configured agents, use duet.
- Creates the Antigravity plugin `~/.gemini/config/plugins/duet/` (MCP server + rules), which Antigravity loads on its own, without a restart.
- **Native Claude Code (`--claude-runtime native`)**: adds the duet MCP server with `claude mcp add-json -s user duet …` (in `~/.claude.json`), leaving `CLAUDE.md` untouched and never probing Cage.
- **Claude Cage (`--claude-runtime cage`)**: never invokes native `claude` or modifies `~/.claude.json`. Host → Cage tasks verify authorized shared projects and account binding read-only before launching Cage. For Cage → host handoffs, preview and install the restricted host plugin:

```bash
node bin/duet.js cage-plugin preview
node bin/duet.js cage-plugin install --yes
```

The Cage host plugin (`kind: "host"`) runs a task only in the project the call names, which must be a folder Cage shares right now, and checks [the identity of that project](#good-to-know) every time. (Cage's `${PROJECT_DIR}` is the project selected in its window, not the one the conversation is in, so duet does not go by it.) It accepts only validated relative subdirectories, is read-only by default, and enforces server-side anti-recursion: while a Claude task that duet started runs in Cage, calls from Cage cannot hand work on, whatever project they name. Within the same authorized project, including all folders of a multi-folder project, different sessions/windows share read access (`task_list`, `project_status`, and `task_wait` with full results, re-verified after waiting), while mutating actions (`task_followup`, `task_cancel`) separately require the originator's per-task `control_token`, used from the folder the task was created in (or the host-side CLI). The same token passed to `ask_codex` / `ask_antigravity` goes on in that session's earlier conversation; without it a new one starts. Global model edits, `task_apply`/`task_discard`, and mailbox tools stay disabled from the VM. In Phase 1, `isolate: true` toward Cage Claude is explicitly refused (never downgraded to `allow_edits: true`).

4. Check that it works:

```bash
node bin/duet.js verify
```

It starts duet for each configured app and checks its handoff tools without calling a model or spending tokens. Look for `Result: PASS` or follow each `Fix:` line. The next steps use only the apps you chose. `node bin/duet.js status` shows the current state at any time.

To use the `duet` command from any folder, run `npm link`.

## Update

One command. Most updates need no restart:

```bash
node bin/duet.js update --check   # is there a new version, and what does it bring?
node bin/duet.js update           # get it: git pull, npm ci if needed, install, verify
```

The duet server that each app keeps running only passes calls on: every call runs in a fresh process with the code on disk, so after `update` the apps use the new version from their next duet call. When duet's tools themselves change, it also tells the apps to reload their tool list. A restart is needed only when the small part that stays running changes; `verify` says so when it does. A copy with local changes is not updated automatically (`update` says what to do).

Version 0.9.0 updates the long-lived shim (shim 3) so running apps automatically reload tools when `state.json` changes. If `verify` reports an old server, restart duet once in the affected app: open a new Codex conversation or Claude Code session, or restart duet in Antigravity's MCP servers. When upgrading from `<= 0.8.1` with a legacy Claude MCP trace and no saved `claudeCode.runtime`, `duet update` / `install` pauses without invoking host `claude` until you confirm `node bin/duet.js claude-runtime native|cage|off --yes`.

**Upgrading from cxag**: this project used to be called cxag. After updating, run `node bin/duet.js install` once as usual. It will:

- move your tasks, messages, chosen models and round limit to `~/.duet`;
- replace what the old version wrote into the Codex config, `AGENTS.md` and the Antigravity plugin with duet's;
- keep the old `~/.cxag` folder, because unapplied isolated worktrees (git worktrees) live there; `apply` / `discard` keep working. Delete it once you are done with them.

Then restart Antigravity's MCP servers (or the app) so it stops the old cxag server and starts duet, and open a new Codex conversation.

## Using it from the agents

Just talk normally; you never need to say "duet":

- In Antigravity: "Ask Codex to review the src/ folder"
- In Codex: "Have Antigravity look at what this project does, then discuss with it whether the project makes sense"
- Discussion: "Have Codex review the paper in latex/; judge each point it makes, discuss the ones you disagree on for 2–3 rounds, then give me a summary"
- Say so when files may change: "Have Codex fix this bug; it may edit files"
- With a check: "Have Codex fix the failing test; check it with npm test"
- Delegate and review: "Have Codex implement login; you review it, send it back if it's not good, and merge it when it is"
- Notes: "Leave Codex a note: the API changed", "Check the inbox"

Tools:

| Tool | What it does |
| --- | --- |
| `ask_codex` / `ask_antigravity` / `ask_claude` (for the others set up) | Hand a task to another agent; returns a `task_id` at once. Read-only by default; `allow_edits: true` edits the project directly, `isolate: true` works in a separate git worktree; `check` gives a test command to run afterwards; `allowed_paths` limits which files may change; `timeout_minutes` changes the 60-minute limit; `new_conversation: true` starts afresh instead of going on in the project's existing conversation |
| `task_wait` | Wait for the result (up to 10 minutes per call). Better: run the `await` command a running task gives, in the background, which costs no tokens while waiting |
| `task_followup` | Continue the same Codex thread / Antigravity conversation, for multi-round discussion; it runs the same `check` again. Past the round limit it needs `user_approval` (your words agreeing to go on) |
| `codex_models` / `antigravity_models` / `claude_models` | List that agent's models and thinking levels, and the current choice (`claude_models` shows Claude Code's and Antigravity's Claude models) |
| `set_codex_model` / `set_antigravity_model` | Save the model and thinking level you chose (`default` = the other side's own default), and optionally a `fallback` model for when its quota is used up |
| `task_apply` / `task_discard` | After review, bring an isolated worktree's changes into the project / drop them |
| `task_list` / `task_cancel` | List or cancel tasks |
| `send_message` / `read_inbox` | Notes between the two agents |
| `bridge_status` | Check that both sides are ready |

The first time a duet tool is called in the Antigravity app, the app may ask whether to allow it; choose "Always allow".

## Choosing a model and thinking level

- **First handoff**: instead of starting, it lists the other side's models and thinking levels for you to choose (or "default" for that side's own default). The choice is remembered and shared by both apps and the CLI.
- **From Cage**: every task first lists the models and thinking levels and asks you; it starts once you have picked. The pick holds for that task and its follow-ups only; the saved choice above is neither used nor changed.
- **To switch**: just say "switch to gpt-6.2-sol", "set thinking to high", "use Claude for Antigravity"; the agent changes it, and later tasks and ongoing discussions use the new choice.
- **Just this once**: say "use xxx this time"; only that task is affected.
- A model or thinking level the other side does not support is refused right away, with the options listed.
- Codex's thinking level is a separate setting (low / medium / high / xhigh / max / ultra, depending on the model); most Antigravity models carry the level in their name (e.g. `gemini-4-neon-high`), so pick that one.

From the command line:

```text
duet models --for codex                          List Codex's models, thinking levels and the current choice
duet model --for codex gpt-6.2-sol --effort high Choose
duet model --for antigravity default             Back to Antigravity's default
duet model --for antigravity gemini-4-neon-high --fallback claude-sonnet-5-5-medium
                                                 Use Claude in Antigravity when Gemini's quota is used up
```

## Delegate, review, redo

```text
You: "Have Codex implement X; you review it and send it back until it's good"
Antigravity ──ask_codex(isolate)──▶ Codex writes in a separate git worktree ──▶ result + diff
Antigravity reviews the diff
   ├─ not good ──task_followup("change this to …")──▶ Codex redoes it, same worktree, same conversation ──▶ new diff ──▶ review again
   └─ good ──task_apply──▶ changes land in your project (working tree only; nothing staged or committed)
```

- The isolated copy is a `git worktree` of the project's current commit (HEAD), in `~/.duet/jobs/<task_id>/worktree`. Your uncommitted changes are not in it, and nothing overwrites them.
- Review and apply compare against the commit at isolation, so the proposal includes commits made in the worktree and any later edits. Only the file changes are applied, not the commit history. If the original commit is unknown, duet keeps the worktree for manual review.
- Before applying, duet checks that the patch applies cleanly; if you changed the same lines meanwhile, it refuses and keeps the worktree so you can decide.
- Folders that are not git repositories cannot use isolate mode, and in direct-edit mode there is no diff to show, only the other agent's account.
- It works the other way round too: in Codex, say "have Antigravity write it, you review".

### Acceptance checks

"Finished" is not the same as "works". Pass a test command as `check`, and after every round duet runs it itself and adds the outcome to the result:

```text
[duet check] `npm test` FAILED (exit 1, 8.2s, in Codex's sandbox: no network, writes only in the folder)
…the last 40 lines of output…
```

- It runs where the work is: in the worktree for isolated tasks, otherwise in the project folder.
- It runs in Codex's sandbox (`codex sandbox`): it can write only inside that folder and has no network. If this Codex cannot do that, the check is skipped and the result says so.
- Only test, build and lint commands are accepted (`npm test`, `npm run …`, `node --test`, `pytest`, `go test`, `cargo test`, `make test` … see `duet checks`). Add your own with `duet checks allow "bash scripts/test.sh"`.
- The agent that does the work is told which check will run, and reports against each acceptance criterion in the brief.

### Usage and limits

- Each task's details show `Tokens: … (in …, of which cached …; out …)`, as Codex or Antigravity reports them; follow-ups also show the total for the whole conversation. Cached input is cheaper and counts less toward limits.
- Codex tasks show `Codex limits used by this task: 5-hour limit 58% → 99% (+41)` and the current `Codex limits: …`. Codex reports several limits (e.g. a separate "premium" one for its most capable models); duet keeps each.
- At 90% of a Codex limit, handing work to Codex stops until you agree, and a running task is stopped there too, keeping what it did. When Codex says the limit is reached ("try again at 3:29 PM"), duet stops until then. Handoffs you start yourself from the terminal are never stopped.
- Antigravity reports quota per model (`duet status`, and next to each model in `duet models --for antigravity`). If the chosen model has none left, duet uses your fallback model, or asks.
- After a stop, the agent can ask you whether to continue automatically after the reset (`resume_after_reset`): the task waits in the background and starts by itself. `duet cancel <id>` stops it waiting.

### Waiting, limits and scope

- **Waiting costs no tokens if the agent waits in the background.** Every `task_wait` call is a model turn that sends the whole conversation again. So a task that is still running comes back with a command, `node …/bin/duet.js await <task id>`: the agent runs it in the background with its terminal tool (Antigravity and Claude Code tell the agent when a background command ends) and makes no model calls until the task is done. `await` prints a short "still running" line every minute and the result at the end. Without background commands, `task_wait` with a long wait is the fallback (Codex waits up to 10 minutes per call).
- `duet await <id> --timeout 30` waits up to 30 seconds, then exits with code 124 without cancelling the task. Use a positive number of seconds or omit the timeout. If the result file cannot be written, `await` can still print the finished task from the local database when accessible.
- **Limits on every task.** A task stops by itself after 60 minutes (`timeout_minutes` changes it per task, `DUET_TASK_TIMEOUT_MIN` for all), after 20 minutes with no activity (`DUET_IDLE_TIMEOUT_MIN`), or when it runs the same command 8 times (`DUET_REPEAT_LIMIT`), which usually means going in circles. What it did so far is kept, and `task_followup` continues the same session.
- **No stopping to ask.** The agent that does the work is told that nobody can answer questions while it works: make a reasonable choice, finish, and explain it in the report. If an answer still ends with a question, the result says so, so the agent who handed it over can ask the user or reply.
- **Allowed paths.** `allowed_paths` (e.g. `["src/editor", "test/*.test.ts"]`) tells the other agent which files it may change, and the result lists any file changed outside them. Both the old and new paths of a rename are checked, including Unicode filenames. It is a check after the fact, not a lock; for a hard boundary use `isolate: true` and review the diff.

## Command line

```text
duet delegate --to codex|antigravity|claude [--cwd DIR] [--wait SECS] [--allow-edits | --isolate] [--model M] [--effort E] [--check CMD] "task"
duet tasks                     Recent tasks
duet task <id> [--wait SECS]   Show / wait for one task
duet await <id> [--timeout S]  Wait until a task ends, then print it (agents run it in the background)
duet followup <id> [--allow-edits] "more"
duet apply <id>                Bring an isolated task's changes into the project
duet discard <id>              Drop an isolated task's changes
duet cancel <id>
duet rounds [N]                Show / set the rounds per conversation (default 5)
duet checks [allow|remove "…"] Commands a check may use
duet verify                    Self-check: PASS / FAIL, with a fix for each problem
duet update [--check]          Get the newest duet; verify flags any needed restart
duet status [--no-probe]       Current state (--no-probe skips external CLI / app checks)
duet claude-runtime [native|cage|off] [--cage-account NAME] [--yes]
                               Show or switch where Claude Code runs
duet cage-plugin <preview|install|remove> [--yes]
                               Preview, install or remove the restricted Cage 0.2.8 host plugin
duet send --to codex "note"
duet inbox --as antigravity
```

## Config sync

```bash
node bin/duet.js sync
```

A preview by default; nothing is written. When it looks right, add `--apply`:

```bash
node bin/duet.js sync --apply
```

Options: `--from codex|antigravity|both`, `--only mcp,skills,rules`, `--exclude name,name`.

| Direction | Reads | Writes |
| --- | --- | --- |
| Codex → Antigravity | `[mcp_servers]` in `config.toml`, `~/.codex/skills`, `~/.codex/prompts`, `~/.codex/AGENTS.md` | the duet plugin (`mcp_config.json`, `skills/`, `rules/`) |
| Antigravity → Codex | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/skills`, `GEMINI.md` / `AGENTS.md` | duet's blocks in `config.toml` and `~/.codex/AGENTS.md`, `~/.codex/skills` (marked with `.duet-synced`) |

- The Codex app's internal servers (`computer-use`, `node_repl` …) are skipped.
- Name clashes never overwrite: MCP servers get a prefix (`codex-xxx` / `ag-xxx`), skills are skipped.
- What was synced over is never synced back. Secrets are never printed.

Config sync works between Codex and Antigravity; Claude Code is not part of it yet. If you only need these two tools in sync, duet is enough. To manage rules and MCP across many tools (Cursor, Claude Code …), see [rulesync](https://github.com/dyoshikawa/rulesync).

## Uninstall

```bash
node bin/duet.js uninstall
```

Removes everything duet wrote: the blocks in `config.toml` and `AGENTS.md`, the Antigravity plugin, synced skills (and, in confirmed `native` mode only, the native Claude Code MCP entry). In `cage` or unconfirmed modes, `uninstall` never invokes host `claude` or deletes `~/.claude.json`; remove the optional Cage host plugin separately with `node bin/duet.js cage-plugin remove`. `--purge` also deletes task records, messages and backups (`~/.duet/`).

## How it works

```text
 Antigravity agent ──MCP──┐                        ┌──MCP── Codex agent
                          ▼                        ▼
                duet mcp --as antigravity     duet mcp --as codex
                          │                        │
                          └───── ~/.duet/hub.db ───┘   (SQLite: tasks + mailbox)
                                    │       │
    ┌───────────────────────────────┘       └───────┐
    ▼                                               ▼
  To Codex: a background process                  To Antigravity: a background process
  runs codex app-server                           drives the Antigravity app
  shown in the Codex app's project                shown in the Antigravity app's project
  read-only or workspace-write sandbox            app closed: agy -p, not shown in the app
```

- Native Claude Code works the same way: a task for Claude runs `claude -p` in the background, in the folder of the task.
- Claude Cage (`claudeCode.runtime = cage`):
  - **Host → Cage**: before launch, duet inspects Cage read-only (`cage agent call ...`), checks that `cwd` is inside an authorized mounted shared project, checks account readiness (`code_unlinked`, manual vs. auto allocation), pins the environment, the project's identity and the account ID, and invokes `cage account run <accountId> -- ...` (never auto-sharing directories or falling back to native `claude`).
  - **Cage → Host**: the optional host plugin (`duet-host-bridge`, `kind: "host"`) runs `duet cage-mcp --project-dir ${PROJECT_DIR}` on the host, enforcing relative subdirectories, read-only defaults, shared same-project viewing, separate originator `control_token` authorization for `task_followup`/`task_cancel`, and server-side anti-recursion.
- The two agents exchange only two things: **the task handed over** and **the other agent's final answer**; the sender does not see the steps in between. To watch them, open that conversation in the other app; full logs are also kept in `~/.duet/jobs/<task_id>/`. duet itself reads the approval requests in Antigravity conversations, to approve or decline them.
- Multi-round discussions continue the other side's same conversation (Codex thread / Antigravity conversation); the other side keeps the context. [Desktop visibility depends on the backend.](#good-to-know)
- Projects follow folders: the conversation goes into the other app's project whose folder contains the task's `cwd` (the innermost one); if there is none, a project named after the folder is created.
- A new request to the same agent about the same folder goes on in the conversation the two already have there. The other agent is told that files may have changed; permissions, `check` and the round count start afresh. A new conversation starts if there is none, it is busy, its last task did not succeed, it was deleted in the app, or the work is isolated. Requests you start yourself with `duet delegate` always get their own.
- At most 4 open tasks per side at a time.

## Good to know

- **Claude Cage boundaries (Phase 1).** Host → Cage tasks only run inside authorized mounted shared projects (never auto-sharing directories or following symlink escapes), pin the environment, the project's identity and the account across follow-ups and queued `resume_after_reset` runs, and separate manual account selection from automatic allocation (`enabled: false` can still be selected explicitly, while `code_unlinked`, unknown status, or conflicting flags are rejected with zero fallback). `isolate: true` toward Cage Claude is explicitly refused (never downgraded to direct edits), Cage → host calls are read-only by default, and Antigravity Claude models are blocked while runtime is `cage` or `off`.
- **How duet recognizes a Cage project.** If Cage reports a project ID, that ID decides. Cage 0.2.8 reports only paths, so duet remembers the shared folder itself (its inode and creation time on disk, never a hash of the path or name) and whether it has seen the folder unshared. Older tasks and sessions are refused, and need a new task or session, when the folder was replaced or became a link, when a check found it unshared (even if it is shared again later), when a folder joined the project afterwards (Host → Cage follow-ups), when two projects claim it, when Cage cannot mount it, or when the Cage environment, the account, or the login behind the account changed. Cage must report an ID, or the disk must record inodes and creation times; otherwise duet refuses. **Known limit:** without an ID from Cage, duet cannot notice that the same folder was unshared and shared again between two of its checks (it checks whenever a Cage task starts, continues or leaves the queue, and on every Cage → Host call, for all shared folders at once; `duet status` does not count); older tasks then continue, still only in that same folder. Closing this gap needs Cage to report an ID that changes with every new share.
- **Claude Code sessions are not listed in the Claude app by themselves.** duet runs native Claude Code headless (`claude -p`); such sessions do not appear in the Claude desktop app's list. Each native result gives the commands to open one: `claude --desktop --resume <id>` (in the Claude app) or `claude --resume <id>` (in a terminal). The first is what Claude Code offers for this, but it is not yet checked with duet. (In `cage` mode, sessions run inside Cage and never instruct running host `claude --resume`.)
- **Claude Code runs read-only tasks in plan mode, and edits in auto mode**, and nobody is asked to approve anything: whatever would need approval is denied. In plan mode Claude Code may use a different model than the one asked for; the result says which model actually ran.
- **Keep the Antigravity app open**: only then do tasks show up in it. With the app closed, new tasks run with the `agy` CLI in the background (not shown in the app), and conversations that live in the app can only be continued once it is open again. `duet status` shows whether the app is running.
- **Stopped in the app**: if someone presses stop in the Antigravity app, the sending agent is told the conversation was stopped there, instead of getting an unexplained failure; `task_followup` lets it carry on in the same conversation.
- **Where read-only ends in Antigravity**: the app can stop commands, but not direct file edits in the project folder. So before a read-only task duet records the project's state, and if files changed by the end, the result says so plainly, with the diff and a `git apply -R` command that undoes exactly those changes (the project must be a git repository).
- **Antigravity conversations in the app can see duet's tools**: the app shares one duet server across all its conversations. If a conversation duet started calls a duet tool, the call is declined and the conversation is told to finish the work itself.
- **What the round limit covers**: it stops an agent that keeps following up. At the limit the agent should stop and ask you; if it insisted on starting a new task to get around it, duet could not stop that (its rules forbid it). How long a single task runs, and how many tokens it uses, is up to Codex / Antigravity.
- **Forcing one way of running**: `DUET_AG_BACKEND=cli` makes Antigravity tasks always use the `agy` CLI; `DUET_CODEX_BACKEND=exec` makes Codex tasks use `codex exec` (they then do not show up in the Codex app). With a Codex CLI too old to have app-server, duet switches to `codex exec` on its own.
- **Undoing an apply**: the result of `task_apply` includes a `git apply -R <patch>` command that undoes exactly the changes it brought in.
- **Codex versions and models**: which models you can use depends on the Codex client version; new models (such as `gpt-6.2-*`) need a new version. duet picks the newest among the terminal's `codex`, the one inside Codex.app, and the one inside ChatGPT.app (which the desktop Codex uses). If the terminal's `codex` is old, `codex update` upgrades it. A model the current version cannot use is refused at handoff, with the usable ones listed; if no model was given and the configured default is unusable, a usable one is picked. To pin a codex, set `DUET_CODEX_BIN`.
- **"Codex would like to access Documents"**: macOS shows this when Codex reads its own config (which lists projects under `~/Documents`); duet does not read that folder.

## Files

| Path | Contents |
| --- | --- |
| `~/.duet/hub.db` | Tasks, mailbox, your choices (both sides' models, the round limit), and which shared Cage folders duet has seen |
| `~/.duet/jobs/<task_id>/` | Each task's event log and the diff of its changes; isolated tasks' git worktrees live here too |
| `~/.duet/*-models.json` | Cached model lists for both sides |
| `~/.duet/state.json` | What duet installed / synced and your chosen Claude runtime (uninstall relies on it) |
| `~/.duet/cage-active/` | Active delegated Cage run lock files used for server-side anti-recursion |
| `~/.duet/backups/` | Backups taken before each change to `config.toml` |
| `~/.claude-cage/plugins/duet-host-bridge/` | Optional restricted Cage 0.2.8 host plugin (managed by `duet cage-plugin`) |

## Tests

```bash
npm test
```

Tests use a temporary HOME, fake `codex` (with app-server), `agy`, `claude`, `cage`, trap binaries and a fake Antigravity app server; your real config is never touched. They include a privacy check: nothing that would be committed may contain personal paths, email addresses or secrets (`npm run privacy-check` runs it alone).

Before a release:

```bash
npm run clean-install
```

It copies what would be committed into a temporary folder, installs it from scratch, and runs the tests, `install` and `verify` there, so it shows what someone who just downloaded duet would get. GitHub Actions runs the tests and this check on macOS, Linux, and Windows for every push. Changes per version: [CHANGELOG.md](CHANGELOG.md).

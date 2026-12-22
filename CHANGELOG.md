# Changelog / 更新日志

## 0.9.0 — 2026-12-22

- **User-selectable Claude Code runtime (`native` | `cage` | `off`).** Choose where Claude Code runs during `install --claude-runtime native|cage|off` or later with `duet claude-runtime`. Binary detection or legacy MCP traces alone never substitute for an explicit runtime choice; genuine native-only upgrades with an explicit `claude-code` model preference keep working without Cage, while ambiguous legacy setups pause without invoking `claude` or `cage` until confirmed. `native` never probes Cage, `cage` never probes or executes host `claude`, and `off` executes neither.
- **Separate Claude Code runtime from Antigravity Claude models.** Antigravity Claude models are labeled as an independent provider using Antigravity's quota. In `cage` or `off` mode, Antigravity Claude models (direct picks, aliases, fallbacks, and quota switches) are blocked while non-Claude Antigravity models continue working normally.
- **Claude Cage (0.2.8+) bidirectional adapter.**
  - Host → Cage: read-only pre-flight verifies Cage readiness, authorized shared projects (no auto-sharing, no symlink escapes), manual selectability vs. auto-allocation (`enabled`), Claude Code link status (`code_unlinked`), and immutable bindings (Cage environment, stable project ID, and stable account ID) across launches, follow-ups, and queued `resume_after_reset` runs; separates quota cache per environment and account ID; terminates the child process on `task_cancel`; refuses cross-environment follow-ups and Phase 1 `isolate: true` without downgrading to direct edits.
  - Cage → Host: adds `duet cage-plugin preview|install|remove` and restricted `duet cage-mcp --project-dir ${PROJECT_DIR}` enforcing project-scoped relative subdirectories, read-only defaults, shared project-level viewing (`task_list`, `project_status`, and `task_wait` with post-wait auth re-verification), separate originator `control_token` authorization for `task_followup`/`task_cancel`, and server-side anti-recursion.
- **Non-probing status & live shim reload (shim 3).** `duet status --no-probe` inspects local state without launching external CLIs or app RPCs, and Cage status separates runtime selection, Cage reachability, host plugin registration, and live verification. The running MCP shim watches `state.json` changes and notifies apps to reload tools; restart older shims once when `duet verify` asks.
- Read-only delegations and follow-ups now pass `SHIFTNOTE_READ_ONLY=1` to agent subprocesses and through per-session Claude Code settings in Cage.
- **Cross-platform Windows compatibility & `windows-latest` CI.** Adds `PATHEXT` binary discovery (`.exe`/`.cmd`/`.bat`), safe npm `.cmd` shim unwrapping and `cmd.exe` escaping, Windows process-tree cancellation (`taskkill`), case-insensitive path boundary checks, PowerShell/CMD read-only command allowlisting, Windows self-discovery guidance in `docs/AGENT_START.md`, and `windows-latest` in GitHub Actions (Windows CI verified; real Windows desktop clients pending hands-on verification).

中文：

- **由用户选择 Claude Code 运行位置（`native` | `cage` | `off`）。** 可在 `install --claude-runtime native|cage|off` 或随时通过 `duet claude-runtime` 选择本机原生、Claude Cage 隔离环境或暂不启用。仅检测到可执行文件或旧版 MCP 注册痕迹不会替代用户选择；真正明确选择原生的老用户升级后无感延续且不依赖 Cage，来源不明或已共存 Cage 的旧配置会先暂停且不启动任何 Claude 进程，直到用户显式确认。`native` 模式下不探测 Cage，`cage` 模式下绝不探测或执行本机 `claude`，`off` 模式下两者均不调用。
- **区分 Claude Code 运行位置与 Antigravity 的 Claude 模型。** 将 Antigravity 中的 Claude 模型标为独立提供方（使用 Antigravity 额度）；选择 `cage` 或 `off` 时拦截 Antigravity 的 Claude 直选、别名、备用模型和额度自动切换，Antigravity 的非 Claude 模型不受影响。
- **新增 Claude Cage（0.2.8+）双向适配。**
  - 宿主机 → Cage：启动前只读校验 Cage 就绪状态、已授权共享目录（不自动共享、拦截软链接越界）、手动可选与自动分配（`enabled`）及 Code 关联状态（`code_unlinked`），并将任务固定到 Cage 环境、项目稳定身份与账号稳定 ID（启动、追问、排队恢复均复核）；按环境和账号 ID 分隔额度缓存；取消任务同步终止底层子进程；拒绝跨环境追问；第一阶段明确拒绝发往 Cage 的 `isolate: true`（不降级成直接改原文件）。
  - Cage → 宿主机：新增 `duet cage-plugin preview|install|remove` 与受限 `duet cage-mcp --project-dir ${PROJECT_DIR}`，服务端强校验相对子目录、默认只读与防递归转派；同项目多会话共享只读查看（`task_list`、`project_status` 及长等待返回前复核授权的 `task_wait`），追问与取消另行校验发起者 `control_token`。
- **无探测状态检查与常驻服务热刷新（shim 3）。** `duet status --no-probe` 可在不调用外部命令或应用接口的情况下检查状态，并分开报告“已选择 / Cage 可达 / 主机插件已注册 / 实机通信已验证”。常驻 MCP 服务监听 `state.json` 变更自动通知刷新工具列表；若 `duet verify` 提示旧版 shim，重启一次即可。
- 只读派单与追问会把 `SHIFTNOTE_READ_ONLY=1` 传给助手子进程。Cage 中的 Claude Code 通过本次会话设置接收标记。
- **跨平台 Windows 兼容与 `windows-latest` CI。** 支持按 `PATHEXT` 查找可执行文件（`.exe`/`.cmd`/`.bat`）、安全解包 npm `.cmd` 与 `cmd.exe` 防注入转义、Windows 进程树终止（`taskkill`）、路径大小写规范化、PowerShell/CMD 只读命令白名单，以及 `docs/AGENT_START.md` Windows 自主排查引导并接入 `windows-latest` CI（Windows CI 已通过，真实 Windows 客户端待验收）。

## 0.8.1 — 2026-12-15

- **[Offline review demo](docs/DEMO.md).** Run `node scripts/demo.mjs` to try two rounds and apply only the accepted revision in a temporary Git repo. The bilingual READMEs now include a 30-second replay and explain when a conversation appears in the desktop app. The demo uses real MCP and Git with a scripted worker.
- **Keep the whole proposal.** Review and apply include commits made after isolation. An unknown base leaves the worktree intact. Scope checks use both sides of a rename and raw Unicode paths.
- **Reliable waiting.** A broken result file no longer hides a stored result or causes a busy loop. Invalid timeouts are rejected. Applying or discarding a worktree refreshes the cached result in every round.
- **Verify the selected agents.** Either Claude Code pairing works without the third client. First install no longer assumes Codex is present.
- **Preserve UTF-8 across pipe chunks.** Restart old MCP servers once if `verify` requests it (shim 2).
- **Tests pass late in the evening too.** Two Antigravity quota tests expected the reset on the same day; after 10 PM it falls on the next day and carries its date. One failing test no longer leaves the quota used up for the tests after it.

中文：

- **[离线审查演示](docs/DEMO.md)。** 运行 `node scripts/demo.mjs`，在临时 Git 仓库完成两轮审查，只应用通过的版本。中英文 README 新增 30 秒实测回放，并注明哪些会话会在桌面端显示。MCP 和 Git 实际运行，模型由离线测试脚本代替。
- **保留隔离副本中的提交。** 审查和应用都包含已提交及后续未提交的改动。缺少原始基准时保留副本。范围检查识别中文文件名和重命名前后的路径。
- **等待结果不再空转。** 缓存异常时可从数据库读取结果；无效超时参数会报错。应用或丢弃副本后，同一副本的各轮缓存都会刷新。
- **只验证所选客户端。** 两种包含 Claude Code 的双端组合都无需第三个客户端。首次自动安装不再假定已装 Codex。
- **修复长文本乱码。** 如 `verify` 提示仍在运行旧 MCP 服务，重启一次即可（shim 2）。
- **晚上跑测试也能通过。** 两个 Antigravity 额度测试默认额度在当天恢复，晚上 10 点以后恢复时间会带上第二天的日期而失败；现在允许带日期。一个测试失败也不会再让后面的测试跟着失败。

## 0.8.0 — 2026-12-11

- **Waiting costs no tokens.** A task that is still running comes back with `duet await <id>`: the agent runs it in the background with its terminal tool and is told when the task ends, instead of calling `task_wait` (a model turn each time) over and over. `await` reads a result file, so it also works from inside an agent's sandbox.
- **Every task has limits.** It stops after 60 minutes (`timeout_minutes`), after 20 minutes without activity, or when it runs the same command 8 times; what it did is kept and `task_followup` continues it.
- **No stopping to ask.** Workers are told nobody can answer while they work; an answer that still ends with a question is flagged.
- **`allowed_paths`**: the worker is told which files it may change, and files changed outside them are listed in the result.

中文：

- **等结果不花 token**：任务还在跑时，返回里给出 `duet await <编号>`，agent 用终端工具在后台运行，任务结束时被通知，不用一次次调用 `task_wait`（每次都是一次模型调用）。`await` 读的是结果文件，在 agent 的沙盒里也能用。
- **每个任务都有限制**：跑满 60 分钟（`timeout_minutes`）、20 分钟没动静、或同一条命令跑了 8 次，就自动停下；已做的部分保留，`task_followup` 可以接着做。
- **不准半途停下来问**：告诉干活的一方没人能回答它；回答仍以提问结尾时会标出来。
- **`allowed_paths`**：告诉干活的一方只能改哪些文件，越界改动的文件会在结果里列出。

## 0.7.0 — 2026-12-11

- **Claude Code joins: any two of Codex, Antigravity and Claude, or all three.** `install --agents codex,antigravity,claude` (or any two) sets duet up for those; running `install` again keeps the choice. Each app only gets `ask_<agent>` tools for the others that are set up. duet is added to Claude Code with its own `claude mcp add-json` (user scope); `CLAUDE.md` is not touched.
- **Tasks for Claude** run headless with `claude -p`: read-only in plan mode, edits in auto mode, and nothing waits for approval (whatever would ask is denied). The session is named "[Codex] …" and follow-ups resume it. Results show tokens, Claude Code's cost estimate, the model that actually ran, and how much of the Claude plan's 5-hour and weekly limits the task used; at 90% an agent's task is stopped, and when the limit is reached duet waits for the reset (`resume_after_reset` works here too).
- **"Claude" on the Claude plan or on Antigravity's quota.** From Codex, "have Claude do it" runs in Claude Code or as a Claude model inside Antigravity; the user chooses once (`claude_models` lists both). Without Claude Code it goes through Antigravity.
- Claude Code sessions duet starts are not listed in the Claude app by themselves; results give `claude --desktop --resume <id>` to open one there.
- **Updates without restarts.** The duet server each app keeps running now only passes calls on: every call runs in a fresh process with the code on disk, and when duet's tools change the app is told to reload them. `duet update` (`--check` to look first) pulls the new version, runs `npm ci` if dependencies changed, then `install` and `verify`. `verify` asks for a restart only when one is really needed (once, coming from an older version).

中文：

- **加入 Claude Code：Codex、Antigravity、Claude 任选两个或三个都用**。`install --agents codex,antigravity,claude`（或其中两个）按选择安装；再运行 `install` 保持原来的选择。每个 App 里只出现已装上的对方的 `ask_<agent>` 工具。duet 用 Claude Code 自带的 `claude mcp add-json` 加入（用户级），不改 `CLAUDE.md`。
- **给 Claude 的任务**用 `claude -p` 在后台跑：只读用计划模式，改文件用自动模式，全程不等人批准（需要批准的一律拒绝）。会话名是“[Codex] …”，打回重做接着同一个会话。结果里写明 token、Claude Code 的花费估算、实际运行的模型，以及这个任务用掉了多少 Claude 套餐的 5 小时和每周额度；到 90% 时 agent 派的任务会停下，额度用完时 duet 等到恢复（同样支持 `resume_after_reset`）。
- **“Claude”用 Claude 套餐还是 Antigravity 的额度**：在 Codex 里说“让 Claude 做”，可以走 Claude Code，也可以走 Antigravity 里的 Claude 模型；第一次由用户选（`claude_models` 两种都列出）。没装 Claude Code 时走 Antigravity。
- duet 启动的 Claude Code 会话不会自动出现在 Claude App 里；结果里给出 `claude --desktop --resume <编号>`，可以在 App 里打开。
- **更新不用重启**：每个 App 里常驻的 duet 只负责转话，每次调用都在新进程里用磁盘上最新的代码处理；工具有变化时通知 App 刷新。`duet update`（先看用 `--check`）拉取新版本，依赖变了就 `npm ci`，再 `install` 和 `verify`。只有真正需要时 `verify` 才会提醒重启（从旧版本升级上来时需要一次）。

## 0.6.0 — 2026-12-11

Fixes for problems found in real use, and more control over quota.

- **Codex limits, stopped in time.** A running Codex task handed over by an agent is now stopped when a limit reaches 90%, keeping what it did (before, the check ran only before a task started; one large task went from 58% to 99% of the 5-hour limit). Each Codex task shows how much of the limits it used. Codex's separate limits (e.g. "premium" for its most capable models) are kept apart, and an empty report no longer erases them. When Codex says the limit is reached ("try again at 3:29 PM"), duet stops until then.
- **Continue after the reset.** With the user's OK, `resume_after_reset` lets a task wait in the background and start by itself once the limit or quota resets.
- **Antigravity quota per model, with a fallback.** duet reads how much quota each Antigravity model has left (`duet status`, `duet models`). When the chosen one has none, it uses the fallback model the user set (e.g. Claude when Gemini runs out: `--fallback`), or stops and lists the models that still have quota.
- **Model choice from Antigravity works reliably.** Reading Codex's model list is retried and falls back to the last list read, instead of saying it could not read it. Model names are matched loosely ("6.2astra", "GPT-6.2-Sol").
- **Tasks from Antigravity's scratch folder** go into one Codex project, "Antigravity scratch", instead of a new project per folder that was hard to find.
- **Outdated servers are flagged.** `duet verify` and `duet status` warn when Codex or Antigravity still runs a duet server from before the last update.
- README: a "Models and quotas: read this first" section; the agent install guide asks about the user's plans and quota.

中文：

- **Codex 额度及时停**：agent 派给 Codex 的任务跑到一半时，任一额度到 90% 就停下，已做的部分保留（以前只在开始前检查；一个大任务曾把 5 小时额度从 58% 用到 99%）。每个 Codex 任务显示它用掉了多少额度。Codex 的几种额度（比如最强模型单独的 “premium”）分开记录，空的报告不再把已知额度清掉。Codex 说额度用完（“try again at 3:29 PM”）时，duet 一直停到那个时间。
- **额度恢复后自动继续**：经用户同意，`resume_after_reset` 让任务在后台等额度恢复后自己开始。
- **Antigravity 按模型看额度，可设备用模型**：duet 读取 Antigravity 每个模型还剩多少额度（`duet status`、`duet models`）。选的模型用完了，就换用户设的备用模型（比如 Gemini 用完用 Claude：`--fallback`），没设就停下，列出还有额度的模型。
- **从 Antigravity 选 Codex 模型更可靠**：读 Codex 模型列表失败会重试，再不行就用上次读到的列表，不再直接说“读不到”。模型名写法宽松（“6.2astra”“GPT-6.2-Sol”都认）。
- **Antigravity 临时文件夹里的任务**统一放进 Codex 的 “Antigravity scratch” 项目，不再每次新建一个难找的项目。
- **提醒重启旧版本**：Codex 或 Antigravity 还在跑更新前的 duet 时，`duet verify` 和 `duet status` 会提醒。
- README 新增“模型和额度：先看这里”；给 agent 的安装说明会先问用户的套餐和额度情况。

## 0.5.0 — 2026-12-10

- **Real token usage and Codex's limits.** Every task shows the tokens it used, as Codex or Antigravity reports them, and a discussion shows its running total. Codex tasks also show how much of the account's 5-hour and weekly limits is used. When a limit is 90% used (`DUET_QUOTA_STOP_PCT` changes it), duet stops handing work to Codex until the user agrees.
- **Acceptance checks.** `ask_*` and `task_followup` take `check`, a test / build / lint command such as `npm test`. duet runs it after the task, in Codex's sandbox (no network, writes only in the folder), and adds PASSED / FAILED and the output to the result. Follow-ups run the same check again. `duet checks` lists the allowed commands; `duet checks allow` adds more.
- **Handoff briefs.** The tools and rules ask for a brief: the user's own words, the goal, what not to touch, acceptance criteria, confirmed facts only. The receiving agent reports against each criterion.
- **Round limit asks why.** When a discussion hits its round limit, the agent must also say why it has not converged.
- **Install by handing it to an agent.** READMEs start with a prompt to copy to your agent; `docs/AGENT_START.md` has the steps (ask first, install, verify, report). New `duet verify` starts duet exactly the way each app will and checks that the Antigravity app's local interface still answers.
- **Release checks.** `npm test` includes a privacy check (personal paths, emails, secrets). `npm run clean-install` installs what would be committed from scratch in a temporary folder and runs the tests, `install` and `verify` there. GitHub Actions runs both on macOS and Linux.

中文：

- **真实用量和 Codex 额度**：每个任务显示用了多少 token（数字来自 Codex / Antigravity 自己的报告），多轮讨论显示累计。Codex 任务还显示账户 5 小时和每周额度用了多少；任一额度用到 90%（可用 `DUET_QUOTA_STOP_PCT` 调整），duet 停止给 Codex 派活，等用户同意再继续。
- **验收命令**：`ask_*` 和 `task_followup` 可以带 `check`（如 `npm test`）。任务做完后 duet 在 Codex 的沙盒里（不联网、只能写项目文件夹）跑一遍，把通过 / 失败和输出写进结果；打回重做时自动再跑。`duet checks` 查看允许的命令，`duet checks allow` 添加。
- **派活单格式**：工具和规则要求按格式写派活内容：用户原话、目标、不要碰什么、验收标准、只写已确认的事实。接活的一方逐条说明是否达到。
- **轮数到上限时要说原因**：除了汇报进展，还要说清为什么一直没收敛。
- **交给 agent 安装**：README 开头有一段复制给 agent 的提示词；`docs/AGENT_START.md` 写了步骤（先问、再装、自检、汇报）。新增 `duet verify`，按两个 App 实际的方式启动 duet，并检查 Antigravity App 的本机接口是否还能用。
- **发布前的检查**：`npm test` 里包含隐私检查（个人路径、邮箱、密钥）。`npm run clean-install` 把要提交的代码放到临时文件夹从零安装，再跑测试、`install` 和 `verify`。GitHub Actions 在 macOS 和 Linux 上自动跑这两项。

## 0.4.0 — 2026-12-02

- Renamed from cxag to **codex-antigravity-duet**; the command is `duet`. `install` moves an old cxag setup over (tasks, chosen models, round limit) and replaces cxag's config blocks; `~/.cxag` is kept for unapplied isolated worktrees.
- A conversation stopped in the Antigravity app is reported as stopped, instead of "finished without an answer".
- README in English and Chinese.

中文：从 cxag 改名为 codex-antigravity-duet，命令是 `duet`；`install` 自动迁移旧的 cxag 设置。在 Antigravity App 里被停止的对话会明确说明。README 改为中英文两份。

## 0.3.0 — 2026-12-02

- Delegated work shows up in both apps: Codex tasks run through `codex app-server` and appear in the Codex app's project for the folder; Antigravity tasks run in the Antigravity app, in its project for the folder (created if missing). Falls back to `codex exec` / the `agy` CLI.
- No approval clicking: read-only Antigravity tasks approve only commands that just read; everything else is declined automatically.
- A discussion stops after 5 rounds (`duet rounds N`) until the user agrees to go on. Conversations duet started in the Antigravity app cannot hand work on.

中文：派出去的对话在两边 App 的对应项目里都看得到；不用手动点同意；同一个会话最多来回 5 轮，到了就停下问用户。

## 0.1.0 — 2026-12-02

- First release (as cxag): Antigravity and Codex hand tasks to each other through MCP, read-only by default; follow-ups continue the same session; isolated git worktrees for "one writes, the other reviews" loops (apply / discard); model and thinking-level choice; a mailbox; config sync of MCP servers, skills and rules.

中文：首个版本（当时叫 cxag）：两边通过 MCP 互相派活，默认只读；接着同一个会话讨论；在独立 git 副本里“一方写、一方审”；选择模型和思考等级；信箱；同步 MCP、skills 和规则。

# Changelog / 更新日志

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

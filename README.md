# cxag：把 Codex 和 Antigravity 连起来

`cxag` 是一个本地小工具，让 OpenAI Codex 和 Google Antigravity 两个编程 agent 能互相派活、讨论、留言，并同步配置。

| 功能 | 说明 |
| --- | --- |
| **Antigravity → Codex** | 在 Antigravity 里说「让 Codex 审查一下……」，cxag 在后台用官方 `codex exec` 跑，结果自动回到 Antigravity。 |
| **Codex → Antigravity** | 在 Codex 里说「交给 Antigravity……」，cxag 在后台用官方 Antigravity 命令行 `agy -p` 跑，结果自动回到 Codex。 |
| **多轮讨论** | `task_followup` 接着同一个会话说，对方记得之前的内容，可以来回讨论、互相挑错。 |
| **派活 + 审查 + 打回重做** | 一方让另一方在独立的 git 工作副本里写代码，拿回改动对比（diff）审查；不满意就打回，在同一个副本、同一个会话里重做；满意了再一键合进项目。 |
| **选模型和思考等级** | 第一次派活时列出对方能用的模型和思考等级让你选，之后记住；想换随时说。 |
| **信箱** | 两个 agent 之间留言，不带任务。 |
| **配置同步** | MCP 服务器、skills、规则文件（AGENTS.md / GEMINI.md）在两边之间同步，先预览再写入，可完全撤销。 |

特点：

- **只用官方命令行**：`codex exec` 和 `agy -p`，不碰任何登录凭证，不调用私有接口。
- **不用来回点同意**：后台运行的任务不会弹窗。只读任务直接放行，需要批准的操作按对方工具的策略自动处理；Codex 里调用 cxag 的工具也不再每次询问。
- **默认只读**：只有你说了「可以改文件」，对方才会改。每个改文件的任务都会附上它到底改了哪些文件和 diff（不会把你自己没提交的改动算到它头上）。
- **任务不会丢**：每个任务由独立的后台进程执行、结果写进本地数据库。MCP 调用超时或对话关掉都不影响。
- **防止互相踢皮球**：被派出去的会话不能再把任务派回来。
- **处理版本和模型不一致**：自动选用机器上版本最新的 Codex（包括桌面 App 自带的那份），所以桌面端能用的高级模型这里也能用。

## 安装

需要：Node 22.13+、Codex（命令行或 Codex.app）、Antigravity，以及 Antigravity 官方命令行 `agy`。

1. 安装依赖：

```bash
npm install
```

2. 安装 Antigravity 官方命令行（只有 Codex → Antigravity 方向需要）：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

`agy` 一般会直接沿用 Antigravity App 的登录；如果派活时提示需要登录，在终端运行一次 `agy` 登录即可。

3. 把 cxag 装到两边：

```bash
node bin/cxag.js install
```

`install` 会做三件事：

- 在 `~/.codex/config.toml` 末尾加一段带标记的 `[mcp_servers.cxag]`（写之前备份到 `~/.cxag/backups/`，原有内容和注释不动），并设置 `default_tools_approval_mode = "approve"`，Codex 调用 cxag 时不再每次询问。
- 在 `~/.codex/AGENTS.md` 末尾加一段带标记的规则：用户提到 Antigravity 时用 cxag。
- 新建 Antigravity 插件 `~/.gemini/config/plugins/cxag/`（MCP 服务器 + 规则），Antigravity 自动加载，不用重启。

装完新开一个 Codex 对话即可使用。检查状态：

```bash
node bin/cxag.js status
```

想在任意目录直接用 `cxag` 命令，可以 `npm link`。

## 在 agent 里怎么用

直接说人话就行，不用提 cxag：

- 在 Antigravity 里：「让 Codex 审查一下 src/ 目录」
- 在 Codex 里：「用 Antigravity 看看这个项目在干什么，然后和它讨论一下这个项目有没有意义」
- 多轮讨论：「让 Codex 审查 latex/ 里的论文，你逐条判断它说得对不对，再和它讨论有分歧的地方，来回 2–3 轮，最后给我汇总」
- 要改文件时说清楚：「让 Codex 修好这个 bug，可以改文件」
- 派活 + 审查：「让 Codex 实现登录功能，你来审查，不好就打回让它重做，好了再合进来」
- 留言：「给 Codex 留言：接口改了」「看看收件箱」

工具：

| 工具 | 作用 |
| --- | --- |
| `ask_codex`（Antigravity 里）/ `ask_antigravity`（Codex 里） | 把任务交给另一边，立刻返回 `task_id`；默认只读，`allow_edits: true` 直接改项目，`isolate: true` 在独立 git 副本里改 |
| `task_wait` | 等结果（每次最多 10 分钟，没完成可以再调） |
| `task_followup` | 在同一个 Codex 线程 / Antigravity 会话里接着说，适合多轮讨论 |
| `codex_models` / `antigravity_models` | 列出对方能用的模型和思考等级，以及当前选择 |
| `set_codex_model` / `set_antigravity_model` | 保存你选的模型和思考等级（`default` = 对方自己的默认） |
| `task_apply` / `task_discard` | 审查通过后把隔离副本里的改动合进项目 / 丢弃 |
| `task_list` / `task_cancel` | 查看、取消任务 |
| `send_message` / `read_inbox` | 两个 agent 之间留言 |
| `bridge_status` | 检查两边是否可用 |

在 Antigravity App 里第一次调用 cxag 的工具时，App 可能会问一次是否允许，选「始终允许」即可。

## 选模型和思考等级

- **第一次派活**：不会直接开始，而是先列出对方能用的模型和思考等级，让你选（也可以选「default」，用对方自己的默认）。选完会记住，两个 App 和命令行共用这个选择。
- **想换的时候**：直接说「换成 gpt-6.2-sol」「思考等级调到 high」「Antigravity 换成 Claude」，agent 会帮你改；之后的任务和正在进行的多轮讨论都用新的。
- **只想这一次用别的**：说「这次用 xxx」，只影响这一个任务。
- 选的模型或等级对方不支持时，会当场拒绝并列出可选项。
- Codex 的思考等级是单独一项（low / medium / high / xhigh / max / ultra，依模型而定）；Antigravity 的大多数模型把等级写在名字里（如 `gemini-4-neon-high`），选对应的那个即可。

命令行里也可以看和改：

```text
cxag models --for codex                          列出 Codex 的模型、思考等级和当前选择
cxag model --for codex gpt-6.2-sol --effort high 选择
cxag model --for antigravity default             恢复 Antigravity 的默认
```

## 派活 + 审查 + 打回重做

```text
你：「让 Codex 实现 X，你来审查，不好就打回重做」
Antigravity ──ask_codex(isolate)──▶ Codex 在独立 git 副本里写 ──▶ 结果 + diff
Antigravity 审查 diff
   ├─ 不好 ──task_followup("这里改成……")──▶ Codex 在同一副本、同一会话里重做 ──▶ 新的 diff ──▶ 再审
   └─ 好了 ──task_apply──▶ 改动写进你的项目（只改工作区，不暂存、不提交）
```

- 隔离副本是项目当前提交（HEAD）的 `git worktree`，放在 `~/.cxag/jobs/<task_id>/worktree`。你还没提交的改动不在副本里，也不会被覆盖。
- 合进项目前会先检查补丁能不能干净地打上；如果你在这期间改了同样的地方，会拒绝合入并保留副本，让你自己决定。
- 不是 git 仓库的文件夹不能用隔离模式；直接改的模式下也就无法列出 diff，只能看对方的说明。
- 反过来同样：在 Codex 里说「让 Antigravity 写，你来审查」。

## 命令行

```text
cxag delegate --to codex|antigravity [--cwd DIR] [--wait 秒] [--allow-edits | --isolate] [--model M] [--effort E] "任务"
cxag tasks                     最近的任务
cxag task <id> [--wait 秒]     查看 / 等待一个任务
cxag followup <id> [--allow-edits] "追加内容"
cxag apply <id>                把隔离任务的改动合进项目
cxag discard <id>              丢弃隔离任务的改动
cxag cancel <id>
cxag send --to codex "留言"
cxag inbox --as antigravity
```

## 配置同步

```bash
node bin/cxag.js sync
```

默认只预览，不写任何东西。确认后加 `--apply`：

```bash
node bin/cxag.js sync --apply
```

可选参数：`--from codex|antigravity|both`、`--only mcp,skills,rules`、`--exclude 名字,名字`。

| 方向 | 读哪里 | 写到哪里 |
| --- | --- | --- |
| Codex → Antigravity | `config.toml` 的 `[mcp_servers]`、`~/.codex/skills`、`~/.codex/prompts`、`~/.codex/AGENTS.md` | cxag 插件里（`mcp_config.json`、`skills/`、`rules/`） |
| Antigravity → Codex | `~/.gemini/config/mcp_config.json`、`~/.gemini/config/skills`、`GEMINI.md` / `AGENTS.md` | `config.toml` 和 `~/.codex/AGENTS.md` 的 cxag 区块、`~/.codex/skills`（带 `.cxag-synced` 标记） |

- Codex App 自己用的内部服务器（`computer-use`、`node_repl` 等）会自动跳过。
- 重名的不覆盖：MCP 服务器加前缀（`codex-xxx` / `ag-xxx`），skill 直接跳过。
- 同步过去的东西不会再被同步回来。密钥不会打印出来。

只想在这两个工具之间同步，用 cxag 就够了。要在更多工具（Cursor、Claude Code 等）之间统一管理规则和 MCP，可以看 [rulesync](https://github.com/dyoshikawa/rulesync)。

## 卸载

```bash
node bin/cxag.js uninstall
```

删掉 cxag 写过的所有东西：`config.toml` 和 `AGENTS.md` 里的区块、Antigravity 插件、同步过去的 skills。你自己的配置恢复原样。加 `--purge` 会连任务记录、信箱和备份（`~/.cxag/`）一起删。

## 工作原理

```text
 Antigravity agent ──MCP──┐                        ┌──MCP── Codex agent
                          ▼                        ▼
                cxag mcp --as antigravity     cxag mcp --as codex
                          │                        │
                          └───── ~/.cxag/hub.db ───┘   (SQLite：任务 + 信箱)
                                    │       │
   交给 Codex：后台进程跑 codex exec ─┘       └─ 交给 Antigravity：后台进程跑 agy -p
   （只读 = read-only 沙箱，可改 = workspace-write）     （只读 = plan 模式，可改 = auto 模式）
```

- 两边互相只传两样东西：**交过去的要求**和**对方的最终回答**。不看对方的日志或聊天记录；完整过程日志留在 `~/.cxag/jobs/<task_id>/`，出问题时排查用。
- 多轮讨论用对方自己的「继续会话」功能（`codex exec resume` / `agy --conversation`），上下文由对方自己保存。
- 每边同时最多 4 个进行中的任务。

## 注意事项

- **Antigravity 侧的任务不会出现在 App 的对话列表里**：它们由 `agy` 命令行在后台跑，结果回到 Codex。
- **Antigravity 只读任务不能跑终端命令**：后台的 plan 模式会自动拒绝终端命令，所以 cxag 让它用自带的看文件 / 搜索工具读项目。需要跑命令（比如跑测试）时，用可改文件或隔离模式，命令在 Antigravity 的沙箱里执行。
- **合进项目后想撤销**：`task_apply` 的返回里有一条 `git apply -R <补丁>` 命令，能精确撤掉这次合入的改动。
- **Codex 版本和模型**：能用哪些模型取决于 Codex 客户端的版本，新模型（如 `gpt-6.2-*`）需要新版本。cxag 会在终端的 `codex`、Codex.app 自带的、ChatGPT.app 自带的（桌面端 Codex 用的就是它）这几个里自动挑版本最新的那个。终端里的 `codex` 太旧的话，可以用 `codex update` 升级。指定了当前版本用不了的模型时，派活当场被拒绝并列出能用的模型；没指定模型而配置里的默认模型用不了时，自动换成能用的。想固定用哪个 codex，设环境变量 `CXAG_CODEX_BIN`。
- **「Codex 想访问文稿」弹窗**：这是 Codex 读取它自己的配置（里面登记了 `~/Documents` 下的项目）时 macOS 弹的，cxag 不读这个文件夹。

## 文件位置

| 路径 | 内容 |
| --- | --- |
| `~/.cxag/hub.db` | 任务和信箱 |
| `~/.cxag/jobs/<task_id>/` | 每个任务的事件日志、最终回复 |
| `~/.cxag/state.json` | cxag 装了 / 同步了什么（卸载靠它） |
| `~/.cxag/backups/` | 每次改 `config.toml` 前的备份 |

## 类似项目

| 项目 | 和 cxag 的区别 |
| --- | --- |
| [zbush/antigravity-codex-plugin](https://github.com/zbush/antigravity-codex-plugin) | 同样双向、用官方命令行；没有隔离副本审查流程、信箱、配置同步、模型兼容处理 |
| [crazyzhang277/codex-antigravity-bridge](https://github.com/crazyzhang277/codex-antigravity-bridge) | 只有 Codex → Antigravity，重点是在独立 git worktree 里并行实现 |
| [aa-blinov/agent-orchestrator](https://github.com/aa-blinov/agent-orchestrator) | 支持更多 agent（Claude Code、OpenCode），同步调用 |
| [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail) | 功能完整的多 agent 信箱 |
| [rulesync](https://github.com/dyoshikawa/rulesync) | 跨十几种工具的规则 / MCP / skills 同步 |

## 测试

```bash
npm test
```

测试用临时 HOME、假的 `codex` 和假的 `agy`，不碰你的真实配置。

[English](README.md) | **简体中文**

[![tests](https://github.com/RealFoye/codex-antigravity-duet/actions/workflows/test.yml/badge.svg)](https://github.com/RealFoye/codex-antigravity-duet/actions/workflows/test.yml)

# Duet：Codex、Antigravity 和 Claude Code 之间的桥

**先看另一个编程助手改了什么，再决定要不要用。** Duet 通过本地 MCP 服务连接 Codex、Antigravity 和 Claude Code。开启 `isolate: true`，让对方在独立的 Git 工作副本里改代码。看过 diff 后，可以打回重做，满意了再应用。

**[30 秒演示 · 文字版](docs/DEMO.md)** · MCP 和 Git 都实际运行，负责改代码的是离线测试脚本，不是真实模型。

![Duet 代码审查：第一版写成“立即购买”，要求在同一副本里改为“核对订单”，最后只应用第二版。](docs/assets/duet-review.gif)

## 三步跑通演示

需要 Node.js 22.13+、npm 和 Git（支持 macOS、Linux 与 Windows）。前两条命令下载项目和依赖，演示本身在临时仓库里离线运行，不用登录编程助手，也不会改动你的助手配置。

```sh
git clone https://github.com/RealFoye/codex-antigravity-duet.git
cd codex-antigravity-duet && npm ci --ignore-scripts
node scripts/demo.mjs
```

已经装好依赖？只跑最后一行。两轮审查中，原目录的按钮一直是 `Continue`。直到调用 `task_apply`，它才变成 `Review order`，改动不会自动暂存或提交。

**要用在自己的项目里？** [连接编程助手](#手动安装) · [查看用法](#在-agent-里怎么用) · [了解 App 与命令行的区别](#注意事项)

> 非官方项目，与 OpenAI、Google、Anthropic 无关。Codex、Antigravity 和 Claude 是各自公司的产品名。

## 主要功能

| 功能 | 说明 |
| --- | --- |
| **Antigravity → Codex** | 在 Antigravity 里说「让 Codex 审查一下……」，duet 在后台开一个 Codex 对话去做，结果自动回到 Antigravity。 |
| **Codex → Antigravity** | 在 Codex 里说「交给 Antigravity……」。无论任务通过 App 还是命令行运行，结果都会返回 Codex。 |
| **也支持 Claude：任选两个或三个** | 按你实际用的装：Codex + Antigravity、Codex + Claude Code、Antigravity + Claude Code，或者三个都装。每个 App 里只出现装上的对方的工具。 |
| **Claude 运行位置：原生 / Cage / 关闭** | 由你决定 Claude Code 在哪里运行：本机原生、Claude Cage（0.2.8+）隔离环境，或暂不启用。配置保存在本机用户目录（`duet claude-runtime`），不可用时明确报错，不跨环境静默回退。 |
| **Claude Code 与 Antigravity Claude 分离** | “Claude Code 在哪里运行”与“是否借用 Antigravity 里的 Claude 模型（独立提供方，走 Antigravity 额度）”相互独立。选择 `cage` 或 `off` 时会屏蔽 Antigravity 里的 Claude 模型，Antigravity 的非 Claude 模型不受影响。 |
| **在哪儿接着聊** | 通过 App 派给 Codex 或 Antigravity 的任务可以在接收方项目里查看。通过命令行运行的 Antigravity 会话不显示在桌面端，Claude Code 会话可按结果中的命令恢复。 |
| **多轮讨论** | `task_followup` 接着同一个会话说，对方记得之前的内容，可以来回讨论、互相挑错。 |
| **一个项目一个对话** | 过一会儿在同一个项目里又让同一个 agent 做别的事，它会接着用之前那个对话，不会每次都新开一个。 |
| **轮数上限** | 同一个会话来回到 5 轮（可改）就停下，由 agent 向你汇报进展并问要不要继续；你同意了才会再给 5 轮。不会两个 AI 自己无限聊下去把 token 耗光。 |
| **验收命令** | 派活时带一条测试命令（`npm test`、`pytest` 等）。对方做完后，duet 在 Codex 的沙盒里跑一遍，把通过 / 失败和输出写进结果，审查的一方拿着证据开始审。 |
| **真实用量和额度** | 每个任务显示用了多少 token（数字来自 Codex / Antigravity 自己的报告），以及用掉了多少 Codex 额度。快到 Codex 上限时 duet 会停下（任务做到一半也会停）问你，也可以等额度恢复后自动继续。Antigravity 按模型检查额度，可以设备用模型（比如 Gemini 用完就用 Claude）。 |
| **派活 + 审查 + 打回重做** | 一方让另一方在独立的 git 工作副本里写代码，拿回改动对比（diff）审查；不满意就打回，在同一个副本、同一个会话里重做；满意了再一键合进项目。 |
| **选模型和思考等级** | 第一次派活时列出对方能用的模型和思考等级让你选，之后记住；想换随时说。 |
| **信箱** | 两个 agent 之间留言，不带任务。 |
| **配置同步** | MCP 服务器、skills、规则文件（AGENTS.md / GEMINI.md）在两边之间同步，先预览再写入，可完全撤销。 |

特点：

- **不碰登录凭证**：Codex 用官方的 `codex app-server` 接口（Codex App 和 VS Code 插件用的就是它）；Antigravity 用 App 在本机给自己的客户端开放的接口。后者不是公开文档里的接口，Antigravity 升级后可能变化；它失效或 App 没开时，duet 自动改用官方命令行 `agy -p`（这时对话不会出现在 App 里）。
- **不用来回点同意**：派出去的任务没人盯着，所以不会停下来等你点：
  - Codex：只读任务用只读沙箱，可改任务用 workspace-write 沙箱，不弹审批。
  - Antigravity，可改任务：用 App 的「自动」权限档，安全的操作由 Antigravity 自己的策略放行，还要问人的一律自动拒绝。
  - Antigravity，只读任务：每条命令都先问，duet 只批准明确只读的命令（`ls`、`cat`、`grep`、`find`、`git log/diff/show` 等），其余一律拒绝，结果里会列出被拒绝了什么。
  - Codex 里调用 duet 的工具也不再每次询问。
- **默认只读**：只有你说了「可以改文件」，对方才会改。每个改文件的任务都会附上它到底改了哪些文件和 diff（不会把你自己没提交的改动算到它头上）。
  - 只读派单时，Duet 给新启动的 Codex、agy 和原生 Claude Code 子进程传入 `SHIFTNOTE_READ_ONLY=1`。Cage 内的 Claude Code 通过本次会话的设置接收标记。即使钩子事件没有权限字段，ShiftNote 也能跳过自动检查和仓库写入。已运行的 Antigravity 桌面应用使用自己的权限设置，无法继承这次派单的环境变量。
- **任务不会丢**：每个任务由独立的后台进程执行、结果写进本地数据库。MCP 调用超时或对话关掉都不影响。
- **防止互相踢皮球、无限循环**：
  - 被派出去的会话不能再派活：Codex 那边直接关掉了 duet；Antigravity App 里的对话想调用 duet 的工具，会被 duet 自动拒绝。即使你在 App 里把 duet 设成了「总是允许」，duet 也能认出调用来自它派出的对话并拒绝。
  - 同一个会话来回最多 5 轮（`duet rounds <N>` 可改），到了就停，agent 必须先向你汇报、说清为什么一直没收敛，再问你；你说继续，它才能带着你的原话再要 5 轮。你自己在终端里用 `duet followup` 不受限制。
  - Codex 报告它的 5 小时或每周额度用到 90%（`DUET_QUOTA_STOP_PCT` 可调）时，duet 停止给 Codex 派活，任务做到一半也会停下，等你同意，剩下的额度留给你自己用。详见[模型和额度](#模型和额度先看这里)。
- **处理版本和模型不一致**：自动选用机器上版本最新的 Codex（包括桌面 App 自带的那份），所以桌面端能用的高级模型这里也能用。

## 安装：交给你的 agent

把下面这段话复制给 Codex、Antigravity、Claude Code，或者任何能用终端的 agent：

> 请在这台电脑上安装 https://github.com/RealFoye/codex-antigravity-duet 。先阅读它的 README.zh-CN.md 和 docs/AGENT_START.md，按里面的步骤做。改我的任何配置之前，先按 AGENT_START.md 问我几个问题，告诉我具体会改什么，等我同意再动手。如果这台是 Windows 电脑且有客户端、命令行或配置目录不在默认路径，请自行在我本机排查定位并适配。装完运行 `node bin/duet.js verify`，把结果告诉我。

agent 会先看看你的环境，问你几个问题（用哪些 App、能不能改它们的配置、duet 放在哪），然后安装，最后运行 `verify` 自检：按所选 App 实际的方式把 duet 启动一遍，不用任何 token。它照着做的步骤写在 [docs/AGENT_START.md](docs/AGENT_START.md)。

## 模型和额度：先看这里

每个人的 AI 套餐不一样：有人额度很宽裕，有人很快就用完。duet 会把每个任务用了多少摆出来，也设了几道刹车，但真正决定花多少的，是你选的模型。

- **为什么 agent 这么费 token**：agent 每做一步（读一个文件、跑一条命令……）就要调用一次模型，而且每次都要把到目前为止的整段对话重新发一遍。一个任务调用 25 次模型、上下文涨到 15 万 token，输入就是大约 250 万 token。其中大部分命中缓存（更便宜，占额度也更少），但额度照样涨得很快。真实例子：一个“审查全部 14 个仓库”的任务，用 Codex 最强的模型加最高思考等级，5 分钟用掉了 Plus 套餐 5 小时额度的 41%。
- **按活选模型**：最强的模型加最高思考等级，只留给难题。日常派出去的活（审查一个文件夹、小修改、写测试），用快一点的模型加低或中等思考等级通常就够了。随时可以换（“Codex 换成 gpt-6.2-sol，思考等级 medium”）。
- **任务别太大**：一个任务一个目标，`cwd` 给对的文件夹，别出“把所有东西都看一遍”这种题：范围越大，步数越多，token 越多。
- **看数字**：每个结果都写着用了多少 token；Codex 任务还写着用掉了多少额度。`duet status` 显示 Codex 的额度和 Antigravity 每个模型的额度。
- **默认开着的刹车**：Codex 任一额度到 90%，duet 就不再给 Codex 派活，任务做到一半也会停下（已做的部分保留）；同一个会话最多来回 5 轮；被派出去的一方不能再派活。
- **额度用完时**，agent 会先问你。你可以让 duet 等额度恢复后自动继续（任务在后台等，电脑要开着），也可以换个模型，或者自己来。
- **Claude Code 会报告你 Claude 套餐的额度**（5 小时和每周），所以和 Codex 一样：每个任务显示用了多少、到 90% 停下、额度恢复后可以自动继续。一个新的 Claude Code 会话还没开始干活，就已经有约 3.8 万 token 的上下文（它的系统提示和工具说明）。
- **Antigravity 每个模型单独算额度，而且里面也有 Claude 模型**。Gemini 用完了，Antigravity 里的 Claude 可能还有额度。设一次备用模型，duet 就会自动换用，并在结果里写明：`duet model --for antigravity gemini-4-neon-high --fallback claude-sonnet-5-5-medium`，或者直接跟 agent 说“Gemini 额度用完就用 Claude Sonnet”。
- **Codex 最强的模型可能有单独的额度**（Codex 里叫 “premium”）。它用完了，普通模型可能还能用。

## 手动安装

需要：Node 22.13+，以及下面至少两个：Codex（命令行或 ChatGPT.app 里的 Codex）、Antigravity App、Claude Code（本机原生 `claude` 命令行或 Claude Cage 0.2.8+）。Antigravity 官方命令行 `agy` 可选：App 没开时才用它。支持 macOS、Linux 与 Windows（**Windows CI 已通过，真实 Windows 客户端待验收**；若 Windows 上某些客户端或命令行路径不固定，让你的 Agent 按 [docs/AGENT_START.md](docs/AGENT_START.md) 在本机自行查找适配即可）。

1. 下载 duet 并安装依赖。装好后别挪这个文件夹：两个 App 都从这里运行 duet。

```bash
git clone https://github.com/RealFoye/codex-antigravity-duet.git
cd codex-antigravity-duet
npm install
```

2. （可选）安装 Antigravity 官方命令行，App 没开时用它兜底：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

`agy` 一般会直接沿用 Antigravity App 的登录；如果派活时提示需要登录，在终端运行一次 `agy` 登录即可。

3. 把 duet 装进你用的 agent：

```bash
node bin/duet.js install                                                          # 装进这台电脑上找到的 agent
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime native # 本机原生 Claude Code
node bin/duet.js install --agents codex,antigravity,claude --claude-runtime cage   # Claude Cage 隔离环境（0.2.8+）
node bin/duet.js install --agents codex,antigravity --claude-runtime off           # 仅连接 Codex 和 Antigravity
```

无论本机仅检测到原生 Claude Code、仅检测到 Claude Cage，还是两者都在（或仅有旧版 MCP 注册痕迹），duet 都不会靠检测结果替你猜测，需显式传入 `--claude-runtime native|cage|off`（或运行 `node bin/duet.js claude-runtime [native|cage|off] --yes`）确认。随时可以查看或切换；切换只影响新任务，跨环境追问会被拒绝并提示新开会话。

再运行 `install` 会保持你之前的选择；用 `--agents` 可以改。对每个 agent 会做这些事：

- 在 `~/.codex/config.toml` 末尾加一段带标记的 `[mcp_servers.duet]`（写之前备份到 `~/.duet/backups/`，原有内容和注释不动），并设置 `default_tools_approval_mode = "approve"`，Codex 调用 duet 时不再每次询问。
- 在 `~/.codex/AGENTS.md` 末尾加一段带标记的规则：按已启用的助手生成对应指引。
- 新建 Antigravity 插件 `~/.gemini/config/plugins/duet/`（MCP 服务器 + 规则），Antigravity 自动加载，不用重启。
- **本机原生模式（`--claude-runtime native`）**：用 `claude mcp add-json -s user duet …` 把 duet 写入 `~/.claude.json`，不改 `CLAUDE.md`，也绝不探测或调用 Cage。
- **Cage 隔离模式（`--claude-runtime cage`）**：绝不执行本机 `claude` 或修改 `~/.claude.json`。宿主机 → Cage 启动前先以只读方式核验项目已授权共享及账号绑定（绝不自动共享目录，也不回落到本机 Claude 或 Antigravity Claude）。Cage → 宿主机通过受限主机插件接入：

```bash
node bin/duet.js cage-plugin preview
node bin/duet.js cage-plugin install --yes
```

该主机插件（`kind: "host"`）只在调用方写明的项目里运行任务：该目录必须正由 Cage 共享，并且每次都核对[该项目的身份](#注意事项)。（Cage 传入的 `${PROJECT_DIR}` 是它窗口里选中的项目，不一定是当前对话所在的项目，所以 duet 不以它为准。）插件只接受经校验的相对子目录，默认只读，并在服务端强制防递归转派：duet 派出的 Claude 任务还在 Cage 里运行时，来自 Cage 的调用无论写哪个项目都不能再派活。同一授权项目（包括多目录项目的各个目录）内的不同窗口/会话可共享只读查看（`task_list`、`project_status` 以及读取完整结果正文的 `task_wait`，长等待返回前会复核项目授权）；而 `task_followup` 与 `task_cancel` 等修改操作需在创建任务的那个目录里，单独凭发起者 `control_token` 授权（或在宿主机终端操作）。把同一个 token 传给 `ask_codex` / `ask_antigravity`，会接着用这个会话之前的对话；不传就新开一个。修改全局模型、`task_apply`/`task_discard` 和信箱工具在第一阶段默认关闭。发往 Cage Claude 的 `isolate: true` 在第一阶段会明确拒绝（不会降级成 `allow_edits: true` 直接改原文件）。

4. 检查装好了没有：

```bash
node bin/duet.js verify
```

它会逐一启动你选中的客户端对应的 duet 服务，检查互相派任务的工具（不调用模型，不用 token）。看到 `Result: PASS` 后，按提示打开对应会话；如果失败，按每条 `Fix:` 修复。`node bin/duet.js status` 随时可以看当前状态。

想在任意目录直接用 `duet` 命令，可以 `npm link`。

## 更新

一条命令，大多数更新不用重启：

```bash
node bin/duet.js update --check   # 有没有新版本、新版本改了什么
node bin/duet.js update           # 更新：git pull、必要时 npm ci、install、verify
```

每个 App 里常驻的 duet 只负责转话：每次调用都在一个新进程里用磁盘上最新的代码处理，所以 `update` 之后，App 下一次调用 duet 就是新版本。duet 的工具本身有变化时，它还会通知 App 刷新工具列表。只有常驻的那一小部分改了才需要重启，到时 `verify` 会提醒。文件夹里有你自己的改动时不会自动更新（`update` 会说明怎么处理）。

0.9.0 更新了常驻服务（shim 3），支持监听 `state.json` 变化自动通知刷新工具列表。如果 `verify` 提示仍在运行旧版本，只需在对应客户端重启一次：新开一个 Codex 对话或 Claude Code 会话，或在 Antigravity 的 MCP Servers 里重启 duet。从 `<= 0.8.1` 升级时，若本机仅有旧版 Claude MCP 注册痕迹而尚未保存 `claudeCode.runtime`，`duet update` / `install` 会先暂停而不调用本机 `claude`，待你运行 `node bin/duet.js claude-runtime native|cage|off --yes` 确认后再继续。

**从 cxag 升级**：这个项目以前叫 cxag。更新后照样运行一次 `node bin/duet.js install`，它会自动：

- 把任务记录、信箱、你选的模型和轮数上限搬到 `~/.duet`；
- 删掉旧版写进 Codex 配置、`AGENTS.md` 和 Antigravity 插件里的 cxag 部分，换成 duet 的；
- 保留旧的 `~/.cxag` 文件夹，因为还没合进项目的隔离副本（git worktree）在里面，`apply` / `discard` 照常可用。处理完后可以删掉它。

然后在 Antigravity 里重启 MCP（或重启 App），让它停掉旧的 cxag、启动 duet；Codex 新开一个对话。

## 在 agent 里怎么用

直接说人话就行，不用提 duet：

- 在 Antigravity 里：「让 Codex 审查一下 src/ 目录」
- 在 Codex 里：「用 Antigravity 看看这个项目在干什么，然后和它讨论一下这个项目有没有意义」
- 多轮讨论：「让 Codex 审查 latex/ 里的论文，你逐条判断它说得对不对，再和它讨论有分歧的地方，来回 2–3 轮，最后给我汇总」
- 要改文件时说清楚：「让 Codex 修好这个 bug，可以改文件」
- 带验收：「让 Codex 修好这个失败的测试，用 npm test 验收」
- 派活 + 审查：「让 Codex 实现登录功能，你来审查，不好就打回让它重做，好了再合进来」
- 留言：「给 Codex 留言：接口改了」「看看收件箱」

工具：

| 工具 | 作用 |
| --- | --- |
| `ask_codex` / `ask_antigravity` / `ask_claude`（装了哪几个就有哪几个） | 把任务交给另一个 agent，立刻返回 `task_id`；默认只读，`allow_edits: true` 直接改项目，`isolate: true` 在独立 git 副本里改；`check` 指定做完后要跑的测试命令；`allowed_paths` 限定能改哪些文件；`timeout_minutes` 改 60 分钟的时限；`new_conversation: true` 不接着用项目里已有的对话，另开一个 |
| `task_wait` | 等结果（每次最多 10 分钟）。更好的办法：在后台运行任务返回里的 `await` 命令，等待期间不花 token |
| `task_followup` | 在同一个 Codex 线程 / Antigravity 会话里接着说，适合多轮讨论，会再跑一遍同样的 `check`；到轮数上限后要带上 `user_approval`（你同意继续的原话）才能接着说 |
| `codex_models` / `antigravity_models` / `claude_models` | 列出那个 agent 能用的模型和思考等级，以及当前选择（`claude_models` 同时列出 Claude Code 和 Antigravity 里的 Claude 模型） |
| `set_codex_model` / `set_antigravity_model` | 保存你选的模型和思考等级（`default` = 对方自己的默认），还可以设一个额度用完时换用的备用模型（`fallback`） |
| `task_apply` / `task_discard` | 审查通过后把隔离副本里的改动合进项目 / 丢弃 |
| `task_list` / `task_cancel` | 查看、取消任务 |
| `send_message` / `read_inbox` | 两个 agent 之间留言 |
| `bridge_status` | 检查两边是否可用 |

在 Antigravity App 里第一次调用 duet 的工具时，App 可能会问一次是否允许，选「始终允许」即可。

## 选模型和思考等级

- **第一次派活**：不会直接开始，而是先列出对方能用的模型和思考等级，让你选（也可以选「default」，用对方自己的默认）。选完会记住，两个 App 和命令行共用这个选择。
- **从 Cage 里派活**：每次都会先列出模型和思考等级问你，你选了才开始。选择只对这一次任务和它的追问有效，不会用到、也不会改动上面保存的选择。
- **想换的时候**：直接说「换成 gpt-6.2-sol」「思考等级调到 high」「Antigravity 换成 Claude」，agent 会帮你改；之后的任务和正在进行的多轮讨论都用新的。
- **只想这一次用别的**：说「这次用 xxx」，只影响这一个任务。
- 选的模型或等级对方不支持时，会当场拒绝并列出可选项。
- Codex 的思考等级是单独一项（low / medium / high / xhigh / max / ultra，依模型而定）；Antigravity 的大多数模型把等级写在名字里（如 `gemini-4-neon-high`），选对应的那个即可。

命令行里也可以看和改：

```text
duet models --for codex                          列出 Codex 的模型、思考等级和当前选择
duet model --for codex gpt-6.2-sol --effort high 选择
duet model --for antigravity default             恢复 Antigravity 的默认
duet model --for antigravity gemini-4-neon-high --fallback claude-sonnet-5-5-medium
                                                 Gemini 额度用完时改用 Antigravity 里的 Claude
```

## 派活 + 审查 + 打回重做

```text
你：「让 Codex 实现 X，你来审查，不好就打回重做」
Antigravity ──ask_codex(isolate)──▶ Codex 在独立 git 副本里写 ──▶ 结果 + diff
Antigravity 审查 diff
   ├─ 不好 ──task_followup("这里改成……")──▶ Codex 在同一副本、同一会话里重做 ──▶ 新的 diff ──▶ 再审
   └─ 好了 ──task_apply──▶ 改动写进你的项目（只改工作区，不暂存、不提交）
```

- 隔离副本是项目当前提交（HEAD）的 `git worktree`，放在 `~/.duet/jobs/<task_id>/worktree`。你还没提交的改动不在副本里，也不会被覆盖。
- 审查和应用都以创建副本时的提交为基准，包含副本里已经提交的改动和之后的编辑。只带回文件变化，不带回提交历史。找不到原始基准时保留副本，留给你手动检查。
- 合进项目前会先检查补丁能不能干净地打上；如果你在这期间改了同样的地方，会拒绝合入并保留副本，让你自己决定。
- 不是 git 仓库的文件夹不能用隔离模式；直接改的模式下也就无法列出 diff，只能看对方的说明。
- 反过来同样：在 Codex 里说「让 Antigravity 写，你来审查」。

### 验收命令

“做完了”不等于“能用”。把测试命令作为 `check` 传进去，每一轮做完 duet 都会自己跑一遍，把结果写进任务结果：

```text
[duet check] `npm test` FAILED (exit 1, 8.2s, in Codex's sandbox: no network, writes only in the folder)
…输出的最后 40 行…
```

- 在改动所在的地方跑：隔离任务在 git 副本里跑，其他任务在项目文件夹里跑。
- 在 Codex 的沙盒（`codex sandbox`）里跑：只能写那个文件夹，不能联网。如果这个版本的 Codex 做不到，就不跑，并在结果里说明。
- 只接受测试、构建、代码检查类的命令（`npm test`、`npm run …`、`node --test`、`pytest`、`go test`、`cargo test`、`make test` 等，用 `duet checks` 查看）。想加自己的命令：`duet checks allow "bash scripts/test.sh"`。
- 干活的一方会被告知要跑哪条验收命令，并按派活单里的验收标准逐条说明是否达到。

### 用量和额度

- 每个任务的详情里有 `Tokens: …（in …, of which cached …; out …）`，数字来自 Codex / Antigravity 自己的报告；打回重做时还会显示整个会话的累计。缓存命中的输入更便宜，占额度也更少。
- Codex 任务会显示 `Codex limits used by this task: 5-hour limit 58% → 99% (+41)`（这个任务用掉了多少额度）和当前的 `Codex limits: …`。Codex 会报告好几种额度（比如最强模型单独的 “premium” 额度），duet 分别记录。
- Codex 任一额度到 90%，就停止给 Codex 派活，正在跑的任务也会在这里停下，已做的部分保留。Codex 说额度用完了（“try again at 3:29 PM”）时，duet 会一直停到那个时间。你自己在终端里派的活不受限制。
- Antigravity 按模型报告额度（`duet status`，以及 `duet models --for antigravity` 里每个模型后面）。选的模型额度用完了，duet 换用你设的备用模型，没设就先问你。
- 停下以后，agent 可以问你要不要等额度恢复后自动继续（`resume_after_reset`）：任务在后台等，到时间自己开始。`duet cancel <编号>` 可以取消等待。

### 等待、限时和改动范围

- `duet await <编号> --timeout 30` 最多等 30 秒，超时后以退出码 124 结束等待，不取消任务。秒数必须为正；不限制时间就省略这个参数。结果文件写不了时，只要本地数据库可读，仍能显示已完成的结果。
- **在后台等就不花 token**。每调一次 `task_wait` 就是一次模型调用，整段对话要重新发一遍。所以任务还没做完时，返回里会附上一条命令 `node …/bin/duet.js await <任务编号>`：agent 用它的终端工具在后台运行这条命令（Antigravity 和 Claude Code 都会在后台命令结束时通知 agent），等待期间不调用模型。`await` 每分钟打一行“还在跑”，结束时打出结果。不能在后台跑命令时，才用 `task_wait` 加长等待时间兜底（Codex 每次最多等 10 分钟）。
- **每个任务都有限制**。任务跑满 60 分钟（单个任务用 `timeout_minutes` 改，全局用 `DUET_TASK_TIMEOUT_MIN`）、连续 20 分钟没有任何动静（`DUET_IDLE_TIMEOUT_MIN`）、或者同一条命令跑了 8 次（`DUET_REPEAT_LIMIT`，通常说明在原地打转），都会自动停下。已经做的部分保留，`task_followup` 可以在同一个会话里接着做。
- **不准半途停下来问**。干活的一方会被告知：干活期间没人能回答它的问题，自己做合理的决定、做完，并在报告里说明。如果回答还是以提问结尾，结果里会标出来，派活的一方可以去问用户或者直接回复。
- **改动范围**。`allowed_paths`（比如 `["src/editor", "test/*.test.ts"]`）告诉对方只能改哪些文件，结果里会列出越界改动的文件。重命名时新旧两个路径都会检查，也支持中文文件名。这是事后检查，不是锁；要硬性隔离，用 `isolate: true` 再审查 diff。

## 命令行

```text
duet delegate --to codex|antigravity|claude [--cwd DIR] [--wait 秒] [--allow-edits | --isolate] [--model M] [--effort E] [--check 命令] "任务"
duet tasks                     最近的任务
duet task <id> [--wait 秒]     查看 / 等待一个任务
duet await <id> [--timeout 秒] 等任务结束再打出结果（给 agent 在后台运行）
duet followup <id> [--allow-edits] "追加内容"
duet apply <id>                把隔离任务的改动合进项目
duet discard <id>              丢弃隔离任务的改动
duet cancel <id>
duet rounds [N]                查看 / 设置每个会话最多来回几轮（默认 5）
duet checks [allow|remove "…"] 验收命令允许用哪些命令
duet verify                    自检：给出 PASS / FAIL，每个问题附解决办法
duet update [--check]          更新到最新版本；是否重启以 verify 提示为准
duet status [--no-probe]       查看当前状态（--no-probe 跳过外部 CLI 与本机应用探测）
duet claude-runtime [native|cage|off] [--cage-account 账号] [--yes]
                               查看或切换 Claude Code 的运行位置
duet cage-plugin <preview|install|remove> [--yes]
                               预览、安装或移除受限的 Cage 0.2.8 主机插件
duet send --to codex "留言"
duet inbox --as antigravity
```

## 配置同步

```bash
node bin/duet.js sync
```

默认只预览，不写任何东西。确认后加 `--apply`：

```bash
node bin/duet.js sync --apply
```

可选参数：`--from codex|antigravity|both`、`--only mcp,skills,rules`、`--exclude 名字,名字`。

| 方向 | 读哪里 | 写到哪里 |
| --- | --- | --- |
| Codex → Antigravity | `config.toml` 的 `[mcp_servers]`、`~/.codex/skills`、`~/.codex/prompts`、`~/.codex/AGENTS.md` | duet 插件里（`mcp_config.json`、`skills/`、`rules/`） |
| Antigravity → Codex | `~/.gemini/config/mcp_config.json`、`~/.gemini/config/skills`、`GEMINI.md` / `AGENTS.md` | `config.toml` 和 `~/.codex/AGENTS.md` 的 duet 区块、`~/.codex/skills`（带 `.duet-synced` 标记） |

- Codex App 自己用的内部服务器（`computer-use`、`node_repl` 等）会自动跳过。
- 重名的不覆盖：MCP 服务器加前缀（`codex-xxx` / `ag-xxx`），skill 直接跳过。
- 同步过去的东西不会再被同步回来。密钥不会打印出来。

配置同步目前只在 Codex 和 Antigravity 之间做，还不包括 Claude Code。只想在这两个工具之间同步，用 duet 就够了。要在更多工具（Cursor、Claude Code 等）之间统一管理规则和 MCP，可以看 [rulesync](https://github.com/dyoshikawa/rulesync)。

## 卸载

```bash
node bin/duet.js uninstall
```

删掉 duet 写过的所有东西：`config.toml` 和 `AGENTS.md` 里的区块、Antigravity 插件、同步过去的 skills（仅在已确认的 `native` 模式下才会移除本机 Claude Code MCP 配置）。在 `cage` 或未确认状态下，卸载绝不执行本机 `claude` 也不会删 `~/.claude.json`；如安装了 Cage 主机插件，可用 `node bin/duet.js cage-plugin remove` 单独移除。加 `--purge` 会连任务记录、信箱和备份（`~/.duet/`）一起删。

## 工作原理

```text
 Antigravity agent ──MCP──┐                        ┌──MCP── Codex agent
                          ▼                        ▼
                duet mcp --as antigravity     duet mcp --as codex
                          │                        │
                          └───── ~/.duet/hub.db ───┘   (SQLite：任务 + 信箱)
                                    │       │
   交给 Codex：后台进程 ── codex app-server ─┘       └─ 交给 Antigravity：后台进程 ── Antigravity App
   对话出现在 Codex App 的对应项目里                       对话出现在 Antigravity App 的对应项目里
   （只读 = read-only 沙箱，可改 = workspace-write）       （App 没开时改用 agy -p，不在 App 里显示）
```

- 本机原生 Claude Code 也一样：给 Claude 的任务在后台用 `claude -p` 跑，在任务的文件夹里。
- Claude Cage 模式（`claudeCode.runtime = cage`）：
  - **宿主机 → Cage**：启动前只读调用 `cage agent call ...` 核验 `cwd` 属于已授权挂载的共享项目、核验账号可用性（区分手动可选与自动分配，拦截 `code_unlinked`），固定环境、项目身份和账号 ID 后，用 `cage account run <accountId> -- ...` 启动（绝不自动共享目录，也不回落到本机 `claude`）。
  - **Cage → 宿主机**：可选主机插件（`duet-host-bridge`，`kind: "host"`）在宿主机运行 `duet cage-mcp --project-dir ${PROJECT_DIR}`，服务端强校验相对子目录、默认只读、同项目共享查看、发起者独立 `control_token` 操作校验与防递归转派。
- 两个 agent 之间只传两样东西：**交过去的要求**和**对方的最终回答**，发起方看不到对方的中间过程。想看过程，在对方 App 里点开那个对话；完整日志也留在 `~/.duet/jobs/<task_id>/`。duet 自己会读 Antigravity 对话里的审批请求，用来自动批准或拒绝。
- 多轮讨论接着用对方的同一个对话（Codex 线程 / Antigravity 对话），上下文由对方自己保存。[能否在桌面端查看取决于运行方式。](#注意事项)
- 项目按文件夹对应：任务的 `cwd` 落在对方 App 哪个项目的文件夹里，对话就放进哪个项目（取最内层的那个）；没有就新建一个，名字用文件夹名。
- 在同一个文件夹里再次派给同一个 agent，会接着用两边在这里已有的对话。duet 会提醒对方文件可能已经改过；权限、`check` 和轮数都重新算。以下情况会新开对话：还没有对话、对话正忙、上一个任务没成功、对话已在 App 里删除，或者任务是隔离运行的。你自己用 `duet delegate` 发起的任务总是单独开对话。
- 每边同时最多 4 个进行中的任务。

## 注意事项

- **Claude Cage 第一阶段边界**：宿主机 → Cage 只在已授权挂载的共享项目里运行（不自动共享、拦截软链接越界），启动、追问和排队恢复均复核环境、项目身份和账号，并区分自动分配与手动可选（`enabled: false` 可显式点名使用；`code_unlinked`、未知状态或标志冲突一律拒绝且零回退）。发往 Cage Claude 的 `isolate: true` 明确拒绝（不降级成直接改原文件）；Cage → 宿主机默认只读；在 `cage` / `off` 模式下屏蔽 Antigravity 的 Claude 模型。
- **duet 怎样认出 Cage 项目**：Cage 给出项目 ID 时，以 ID 为准。Cage 0.2.8 只给路径，所以 duet 记住共享目录本身（磁盘上的 inode 和创建时间，不是路径或名称的哈希），以及是否见过它被取消共享。遇到以下情况，旧任务和旧会话会被拒绝，需要新建任务或会话：目录被替换或变成链接；某次检查发现它已取消共享（之后重新共享也不恢复）；项目后来加入了别的目录（宿主机 → Cage 的追问）；两个项目同时包含它；Cage 挂载不了它；Cage 环境、账号或账号背后的登录身份变了。Cage 没给 ID、磁盘又不记录 inode 和创建时间时，duet 一律拒绝。**已知限制**：Cage 不给 ID 时，如果同一个目录在 duet 两次检查之间被取消共享又重新共享，duet 看不出来（Cage 任务启动、追问、排队结束，以及每次 Cage → 宿主机调用时，duet 都会一次检查全部共享目录；`duet status` 不算），旧任务会继续，但仍只限于这个目录。要补上这一点，需要 Cage 提供每次重新共享都会变化的 ID。
- **原生 Claude Code 的会话不会自动出现在 Claude App 里**。duet 用无界面方式（`claude -p`）运行本机原生 Claude Code，这样的会话不会出现在 Claude 桌面 App 的列表里。每个原生结果都会给出打开它的命令：`claude --desktop --resume <编号>`（在 Claude App 里打开）或 `claude --resume <编号>`（在终端里打开）。前一个是 Claude Code 为此提供的办法，但还没有和 duet 一起实测过。（在 `cage` 模式下会话运行于 Cage 内，不会提示在本机运行 `claude --resume`。）
- **Claude Code 只读任务用计划模式，改文件的任务用自动模式**，全程没人需要点批准：需要批准的操作一律拒绝。计划模式下 Claude Code 实际用的模型可能和你选的不一样，结果里会写明实际用了哪个。
- **Antigravity App 要开着**：任务才会出现在 App 里。App 没开时，新任务改用 `agy` 命令行在后台跑（不在 App 里显示）；已经在 App 里的对话要接着聊，需要先打开 App。`duet status` 会显示 App 是否在运行。
- **在 App 里点了停止**：派活的一方会收到「在 Antigravity App 里被停止了」，而不是一个说不清的失败；想让它接着做，用 `task_followup` 继续同一个对话。
- **Antigravity 只读任务的边界**：App 能拦住命令，但拦不住它在项目文件夹里直接改文件。所以只读任务开始前 duet 会记下项目状态，结束后如果发现文件被改了，结果里会明确警告，并附上 diff 和一条能精确撤销的 `git apply -R` 命令（项目需要是 git 仓库）。
- **在 App 里的 Antigravity 对话也能看到 duet 的工具**：因为 App 对所有对话共用一个 duet。duet 派出去的对话一旦调用 duet 的工具，会被自动拒绝，并告诉它自己把活干完。
- **轮数上限的边界**：上限防的是 agent 自己没完没了地追问。到上限后 agent 应当停下来问你；如果它硬要开一个新任务绕过去，duet 拦不住（规则里明确禁止了）。单个任务内部跑多久、用多少 token，由 Codex / Antigravity 自己控制。
- **想固定走某一种方式**：环境变量 `DUET_AG_BACKEND=cli` 让 Antigravity 任务总用 `agy` 命令行；`DUET_CODEX_BACKEND=exec` 让 Codex 任务改用 `codex exec`（这样不会出现在 Codex App 里）。Codex 命令行太旧、没有 app-server 时，duet 会自动改用 `codex exec`。
- **合进项目后想撤销**：`task_apply` 的返回里有一条 `git apply -R <补丁>` 命令，能精确撤掉这次合入的改动。
- **Codex 版本和模型**：能用哪些模型取决于 Codex 客户端的版本，新模型（如 `gpt-6.2-*`）需要新版本。duet 会在终端的 `codex`、Codex.app 自带的、ChatGPT.app 自带的（桌面端 Codex 用的就是它）这几个里自动挑版本最新的那个。终端里的 `codex` 太旧的话，可以用 `codex update` 升级。指定了当前版本用不了的模型时，派活当场被拒绝并列出能用的模型；没指定模型而配置里的默认模型用不了时，自动换成能用的。想固定用哪个 codex，设环境变量 `DUET_CODEX_BIN`。
- **「Codex 想访问文稿」弹窗**：这是 Codex 读取它自己的配置（里面登记了 `~/Documents` 下的项目）时 macOS 弹的，duet 不读这个文件夹。

## 文件位置

| 路径 | 内容 |
| --- | --- |
| `~/.duet/hub.db` | 任务、信箱、你的选择（两边的模型、轮数上限），以及 duet 见过的 Cage 共享目录 |
| `~/.duet/jobs/<task_id>/` | 每个任务的事件日志、改动的 diff；隔离任务的 git 副本也放在这里 |
| `~/.duet/*-models.json` | 两边模型列表的缓存 |
| `~/.duet/state.json` | duet 装了 / 同步了什么，以及你选择的 Claude 运行位置（卸载靠它） |
| `~/.duet/cage-active/` | 正在运行的 Cage 派单锁文件（用于服务端防递归转派） |
| `~/.duet/backups/` | 每次改 `config.toml` 前的备份 |
| `~/.claude-cage/plugins/duet-host-bridge/` | 可选的受限 Cage 0.2.8 主机插件（由 `duet cage-plugin` 管理） |

## 测试

```bash
npm test
```

测试用临时 HOME、假的 `codex`（含 app-server）、`agy`、`claude`、`cage`、陷阱程序和假的 Antigravity App 本机服务，不碰你的真实配置。测试里包含隐私检查：要提交的文件里不能有个人路径、邮箱或密钥（单独跑：`npm run privacy-check`）。

发布前：

```bash
npm run clean-install
```

它把要提交的代码复制到临时文件夹，从零安装，再跑测试、`install` 和 `verify`，看看别人刚下载 duet 时能不能装好、能不能用。GitHub Actions 每次推送都会在 macOS、Linux 和 Windows 上跑测试和这项检查。每个版本改了什么：[CHANGELOG.md](CHANGELOG.md)。

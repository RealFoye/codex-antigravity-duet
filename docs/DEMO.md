# Duet offline demo · 离线演示

[English README](../README.md) · [简体中文](../README.zh-CN.md) · [30-second replay](assets/duet-review.gif) · [Source](../scripts/demo.mjs)

The next button opens an order review, but the first patch says **Buy now**. Ask for a correction before accepting anything. The change that reaches the original checkout is **Continue → Review order**.

下一步只是核对订单，第一版却把按钮写成了“立即购买”。把它打回重做，原目录里最终只有“继续 → 核对订单”这一处未暂存的修改。

## Run it

From the repository root with Node.js 22.13+, npm and Git in a POSIX shell (tested on macOS):

```sh
npm ci --ignore-scripts  # fresh clone only
node scripts/demo.mjs
```

**What actually runs:** The MCP SDK client starts Duet’s real stdio server. The `codex` argument names the caller role, not a Codex process. Duet runs Git and its normal worktree, follow-up and apply logic. The [scripted worker](../test/fixtures/fake-agy.mjs) stands in for `agy` and receives an explicit file edit with each prompt. The script uses a temporary home and Git repo and removes both on exit.

**What this does not test:** a model’s judgment, a live account, desktop conversation visibility or real-world latency. The GIF replays the script’s output at reading speed. The script prints the calls and checks, not raw MCP payloads or temporary paths.

**演示边界：** SDK 客户端通过标准输入输出调用真实的 Duet MCP 服务。这里的 `codex` 只是调用方角色，未启动 Codex。Git 工作副本、两轮追问和应用补丁都实际执行，`agy` 则由测试脚本按预设内容改文件。演示退出后清理临时用户目录和仓库。动图按阅读速度回放实测输出，不能据此判断真实模型能力、客户端可见性或耗时。

## What the script checks

| Call | Evidence |
| --- | --- |
| `ask_antigravity` with `isolate: true` | The reported diff and the separate worktree both contain `Buy now`. The original file and Git status are unchanged. |
| `task_followup` | A new task resumes the same conversation and worktree. Its complete diff is relative to `Continue`, not the rejected draft. The original checkout is still clean. |
| `task_apply` | Only `Review order` is applied. The worktree is removed. The index is clean, the original commit is unchanged and only `checkout.html` is modified. |

## Captured output · 实测输出

```text
Duet | Real MCP + Git | Offline scripted worker

1. Start with a clean checkout
$ cat checkout.html
<button>Continue</button>
Original checkout: clean

2. Review the first diff
ask_antigravity  isolate: true
Clarify the checkout button.
-<button>Continue</button>
+<button>Buy now</button>
Original checkout: clean

3. Ask for a revision
task_followup  same session + worktree
This opens a review. No charge yet.
-<button>Continue</button>
+<button>Review order</button>
Original checkout: still clean

4. Apply only the revision
task_apply  revision 2
$ cat checkout.html
<button>Review order</button>
$ git status --short
 M checkout.html
Unstaged. No new commit.
```

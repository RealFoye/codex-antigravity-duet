# Duet 可靠性复核 · 2026-12-14

基线：`64399d8e6a001d96b14fce37d551aef55f6dbb5b`（0.8.0）。在 Linux、Node 24.24.0、Git 2.56.1 下使用临时 HOME、临时 Git 仓库、假 CLI 和本机模拟服务。没有调用在线模型，也没有改动真实客户端配置。测试中的提交、推送和安装仅发生在一次性夹具中。

## 先修复可复现的问题

| 优先级 | 修改前观察到的现象 | 修改位置与处理 |
| --- | --- | --- |
| P0 | 隔离副本中已提交的工作被 `apply` 判为没有改动，副本被移除；后续有编辑时只带回最后的编辑。 | `src/git.js`：审查及应用均以创建副本时记录的提交为基准。基准缺失时拒绝自动应用，保留副本。应用的是文件变化，不合并提交历史。 |
| P1 | 在包含 Claude Code 的两种双端组合中，`verify` 会要求未选择的第三端。自动安装还会给不存在的 Codex 写配置。 | `src/setup.js`、`src/verify.js`、`src/cli.js`：按实际安装和所选客户端判断，核对所需工具并给出相符的下一步。 |
| P1 | 结果缓存写不了时，已完成的 `await` 仍持续空转；空的 JSON 对象会输出 `undefined`。无效超时值会造成无限等待。另一轮关闭副本后，旧轮次仍显示待应用。 | `src/tasks.js`、`src/cli.js`：缓存无效时直接显示数据库结果；校验正数时限并按剩余时间等待；同步更新各轮副本状态。 |
| P1 | 重命名会漏掉原路径，Git 默认转义的中文路径导致范围判断错误。 | `src/git.js`：用 NUL 分隔原始路径，范围检查单独核对重命名前后两端。该检查仍为事后报告。 |
| P1 | 长中文文本经 JSONL、MCP 管道分块后出现替换字符。 | `src/runner.js`、`src/mcp-shim.js`、`src/check.js`、`src/codex-appserver.js`：使用流式 UTF-8 解码；常驻服务版本更新为 2。旧实例按 `verify` 提示重启一次。 |
| P2 | Node 24 的默认测试输出不是 TAP，原测试硬编码 TAP 行，基线 89 项仅 88 项通过。 | `test/usage-check.test.js`：测试夹具显式选用 TAP，不放宽断言；`test/update.test.js` 核对新的常驻服务版本。 |

新增 `test/duet-regressions.test.js`：13 个回归案例在各自修复前复现问题，修复后 13 个均通过。同步修改 `README.md`、`README.zh-CN.md`、`docs/AGENT_START.md` 与 `CHANGELOG.md`。

## 复核方式

使用锁文件安装依赖后，在项目根目录执行：

```sh
node --disable-warning=ExperimentalWarning --test test/duet-regressions.test.js
npm test
npm run privacy-check
npm run clean-install
```

回归测试实际经过 `bin/duet.js` 的 `apply`、`discard`、`await`、`install`、`verify` 和 MCP 标准输入输出。模拟测试不证明真实客户端已登录、在线模型可用、桌面端接口稳定，也不等于 macOS 实机验收。

## 下一步建议（未实施）

1. 首屏先放一个可回放的隔离审查案例：同一任务的第一轮差异、第二轮改动和最终应用结果。用一行标明“项目尚未变更”或“已应用”，再展示完整功能表。
2. 把三种配对的安装命令、核验时应出现的工具和下一步并排对照；按客户端区分桌面可见性、官方 CLI 回退、只读能力和限制。
3. 在 CI 中同时覆盖支持的 Node 22 和 24；保留跨轮次、中文输出和临时 HOME 测试。另设取得明确许可后才运行的真实客户端兼容性清单，不在自动测试里动用真实账号。

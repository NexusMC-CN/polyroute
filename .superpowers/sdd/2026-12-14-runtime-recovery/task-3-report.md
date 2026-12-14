# Runtime recovery task 3 report

日期：2026-12-15
工作树：`E:\CodexTrees\polyroute-runtime-recovery-20261214\polyroute`
基线：`024f887 docs: refine bridge compatibility and proxy input boundaries`

## 交付

- Supervisor 通用停止等待从 2 秒 + 2 秒改为 2 秒 + 1 秒；Gateway 停止将最多 500ms 控制请求计入共同的 3000ms 截止，剩余预算分配到优雅退出和强制退出等待。
- Ingress 启动失败后的清理等待同样改为 2 秒 + 1 秒，消除该独立路径超过单子进程 3 秒预算的问题。
- 新增真实 Node 候选停在插件初始化的预算与 close 测试。候选已发送 boot 并收到 launch，但插件一直未完成，因此不报告 ready。恢复在启动上限后失败并清理候选；close 中止等待并清理候选、活动 Go 和入口 PID。
- 保留现有 20 秒恢复操作截止及最多 10 秒清理空间，不改未确认 pending 候选的所有权或恢复目标逻辑。现有 `checkGateway` 在收到 startup 后仍保留原有 5 秒退出上限。
- 更新 `docs/runtime.md`、`docs/bridge.md`、`docs/progress.md`，记录恢复/预算/后续新调用与不重放语义，以及当前仅 HTTP/1.1、TLS/HTTP2/HTTP3 由前置代理承担、受信前置代理配置尚未实现的边界。

## TDD 与定向证据

1. `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/cli/test/runtime/supervisor.test.ts`：将原 2+2 等待保留时，新增用例正确失败，`finishedWithinBudget` 在 3000ms 仍为 false；改为 2+1 后 1/1 通过。
2. `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/cli/test/runtime/ingressbudget.test.ts`：原 Ingress 2+2 清理正确失败，3000ms 尚未结束；总等待改为 3 秒后 1/1 通过。
3. 真实预算测试首轮失败于 PID marker 未生成，定位为测试只观察 OS PID 消失而未等待 ChildProcess exit 状态更新。测试现先等待持有 child 的 `exitCode` / `signalCode`，各用例独立启动 fixture；不把该夹具失败作为有效生产行为红灯。真实预算与关闭用例验证已有截止行为，均未在本任务首次观察到失败的生产症状。
4. `pnpm build`：退出 0。
5. `pnpm check:structure`：退出 0，242 个代码文件。
6. `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/cli/test/runtime/supervisor.test.ts packages/cli/test/runtime/ingressbudget.test.ts packages/cli/test/runtime/recoverybudget.test.ts`：3 个文件、4 项全部通过，32.84 秒。
7. `git diff --check`：退出 0。

## 完整验证状态

本报告提交时，完整 `pnpm typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install` 尚待本任务最后一次顺序执行。上述定向结果不代替完整套测。本任务未运行远端 CI，未执行 Linux/macOS 实机或 Go race；不声称 Supervisor 强杀接管和跨平台运行验收完成。

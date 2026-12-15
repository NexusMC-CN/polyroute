# Runtime recovery task 2 report

日期：2026-12-14
工作树：`E:\CodexTrees\polyroute-runtime-recovery-20261214\polyroute`
基线：`4d07beb docs: plan staged recovery behavior and verification`

## 交付

- 新增 `packages/cli/src/runtime/recovery.ts`，实现逐组件连续失败门限、进程退出立即恢复、成功清零和 1/2/4/8/16/30 秒封顶退避。
- 扩展 CLI Supervisor：先探测 Node，再探测 Gateway，最后处理 Ingress；保存 Node reload 与 Gateway/Node 配对事务的具体候选、请求、Ingress target 和阶段。收到对应 reload/switch 成功响应前不更新活动进程或清理候选；ACK 丢失后退避重提同一目标。候选进程已退出时才创建替代候选。
- 活着但不健康的 Gateway 使用隔离的 Node/Gateway 配对；候选 Node 使用明确绑定的候选 Bridge，旧 Node 在入口明确切换前继续使用旧 Bridge。死 Gateway 且 Node 独立健康时，在 Bridge 重新认证确认后复用该 Node。
- Ingress 恢复先提交当前具体 target；健康门限触发后持续失败的控制请求重试，连续三次控制失败才重启入口。留存的未确认发布候选优先重提其当前恢复 target，不进入普通入口健康重启分支。
- 单轮恢复使用 20 秒操作截止和最多 10 秒有界清理预算；close 会取消并等待运行中的恢复，再尽力停止入口、所有 Gateway 与所有受管 child，最后汇总清理错误。
- watch tick 在恢复未收敛或退避中不开始构建；rollback 在提交前检查恢复状态。源码变化保留在输入指纹之外，恢复成功后仍会触发构建。
- 更新 `docs/runtime.md` 说明健康门限、具体确认、退避、发布阻塞和恢复边界。

## TDD 证据

1. 先新增真实 CLI Node kill 回归，临时应用同时提供 Go route、Node route 和 Go Bridge 调用。`pnpm build` 后按计划运行 `packages/cli/test/command/recovery.test.ts`，基线失败：Node 被杀后 15 秒窗口内 Node/Bridge 请求始终未恢复，`expect.poll` 返回 `false`，而 Go route 仍可服务。这证明缺的是运行中 Node 的恢复路径。
2. 为恢复策略先写测试再新增模块；第一次运行因 `recovery.ts` 缺失而失败。实现后策略测试通过，覆盖进程退出立即恢复、存活进程三次失败且跨度至少 5 秒、健康探测清除连续失败，以及封顶退避序列。
3. 先写 application recovery gate 测试；红灯时 recoveryReady=false 仍发布到了 `gen-b`，rollback 也未拒绝。加入 tick 与 rollback 门控后，两个测试转绿，并覆盖恢复后保留的源码修改继续发布。
4. 在真实应用测试中注入一次 Node readiness 503，确认 Node PID 不变且业务 route 仍 200；随后杀 Node、在 Gateway 已切到候选后丢弃第一次 reload ACK。测试断言运行时状态暂不确认、候选仍存活，第二次 reload body 完全相同，最终活动 PID 就是同一候选。Go PID、Ingress PID、地址、generation、四项身份和 current 指针原始字节保持不变。另在 pending ACK 状态 close，断言候选被回收。
5. 真实 Gateway readiness 反复失败用例验证门限前旧 Node 的 Bridge 仍返回旧 Gateway PID；达到门限后 Node/Gateway 候选配对切入且 PID 改变，Ingress PID 不变。Ingress 控制模拟前两次 503、第三次确认，确认入口不提前重启。
6. 完整 CLI 套测第一次发现两个集成边界：handoff 留存候选期间普通 Ingress 探测会把未确认目标误分类为故障；Ingress 重启后的明确 API 重试需要等待退避窗口。修正为留存候选优先重提固定 target，并让集成测试等待计划内退避后重试。handoff 单测和 Ingress recovery 2 项随后通过。
7. 只读审查发现 close 的一次 Gateway 清理异常会跳过其余 child；改为 `Promise.allSettled`，继续尝试所有受管 child 后汇总失败。最终构建及覆盖 pending close 的恢复测试通过。

## 验证

- `pnpm build`：退出码 0（包括最终 close 清理变更之后）。
- 完整计划 CLI 回归命令：9 个测试文件、38 项测试通过，耗时 248.63 秒。该轮发生在最后的 close `allSettled` 清理硬化之前。
- close 硬化后的定向复验：`recovery.test.ts application.test.ts ingressrecovery.test.ts command/recovery.test.ts`，4 个文件、19 项测试通过，耗时 76.08 秒。
- `pnpm check:structure`：通过，验证 238 个代码文件；在最终 CLI 改动之后重跑。
- `git diff --check`：通过，无空白错误。

`allSettled` 的错误分支无法用正常操作系统子进程稳定制造；其正常 pending-close 路径由真实 Node/Gateway/Ingress 进程测试覆盖。

## 文件边界

本任务提交只包含 CLI runtime 源码、CLI runtime/command 测试、`docs/runtime.md` 和本报告。另一个 Agent 修改的 Node Bridge 测试与规格文档未包含在本提交。

## 定向复审修复（c913801 后）

- 修复 pending Node 确认丢失后 Gateway 退出的恢复移交：将同一健康 Node 候选转交给 Gateway 事务，未移交时保留原所有权，前置失败清理新建的配对。
- 修复 Gateway 候选在事务登记前 readiness 失败时跳过清理的问题，Go/Node 独立尽力停止。
- 在 pending Node/Gateway 内确认具体 Ingress target；持续控制失败达到 3 次且跨度 5 秒时，用原公开地址重启 Ingress 并提交同一候选，成功后清理旧的全局 pending target。
- 新增 pendingrecovery.test.ts 六个真实进程用例。前四个在修复前复现失败（由原实现者记录 RED），修复后 4/4 通过；后两个补充 Node pending 期间 Ingress 退出/持续失败，未单独记录 RED。
- 最新验证：pnpm build 退出码 0；pendingrecovery、ingressrecovery、command/recovery 三个文件 9 项测试全部通过，142.91 秒；git diff --check 无错误。

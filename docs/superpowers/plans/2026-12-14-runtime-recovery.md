# 运行时恢复闭环实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 当前不可变代次在 Node 单独故障、Bridge 会话断开、Go/Ingress 退出或持续不健康后能够有界恢复。

**架构：** 沿用常驻入口和私有应用配对，恢复不编译和不写代次指针。CLI 用串行事务保存具体候选，确认选中目标后再清理旧进程。Runtime facade 单飞重新认证失效会话，只发送后续新调用。

**技术栈：** TypeScript、Node 24、Fastify 5、Go 1.26、Vitest、现有 IPC v2 与认证控制协议。

**已批准规格：** `docs/superpowers/specs/2026-12-14-runtime-recovery-design.md`（2026-12-14 用户确认按此方案实现）。

---

## 文件职责与全局约束

- `packages/node/src/bridge/ipc/client.ts`：记录单会话是否终结，保留 raw client 不重连、不重放的行为。
- `packages/node/src/bridge/runtime.ts`：保存受管理连接目标、稳定 facade、单飞重连、显式替换与关闭的竞争处理。
- `packages/cli/src/runtime/recovery.ts`：恢复阈值、退避、组件故障证据和恢复结果；状态机与启动操作分离。
- `packages/cli/src/runtime/supervisor.ts`：私有进程绑定、同代次恢复事务、pending 候选及清理。
- `packages/cli/src/runtime/ingress.ts`：认证检查入口身份与公开地址。
- `packages/cli/src/runtime/application.ts`：串行恢复、阻止未收敛状态下的新发布，恢复后保留变更指纹。
- `docs/runtime.md`、`docs/bridge.md`：实际恢复能力和明确边界。

不改应用 go.mod/go.work，不修改 wire schema 或增加新代次。健康 Go/Ingress 在 Node 恢复中不重启。持有旧配对的流和业务调用不重放。所有新增测试必须先在未修复行为上看到正确失败；用条件等待取代固定等待。

## 任务 1：受管理 Bridge facade 会话恢复

**文件：** 修改 `packages/node/src/bridge/ipc/client.ts`、`packages/node/src/bridge/runtime.ts`；测试 `packages/node/test/bridge/facade.test.ts` 与必要的 `packages/node/test/bridge/ipc/client.test.ts`。

- [ ] 写失败行为测试：使用 `localServer()` 安装一次 facade，发出一个在途调用后销毁 socket；在途调用 unavailable，后续两次并发调用成功且只新增一次握手；旧调用的 operation 只在 server.requests 中出现一次。

```ts
const facade = app.polyrouteGo!
const oldCall = facade.callBytes('wait.bytes', Uint8Array.of(1)).catch(error => error.kind)
await vi.waitFor(() => expect(server.requests).toHaveLength(1))
for (const socket of server.sockets) socket.destroy()
expect(await oldCall).toBe('unavailable')
expect(await Promise.all([
  facade.callJson('echo.json', { fresh: 1 }),
  facade.callJson('echo.json', { fresh: 2 }),
])).toEqual([{ fresh: 1 }, { fresh: 2 }])
expect(app.polyrouteGo).toBe(facade)
```

- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts packages/node/test/bridge/facade.test.ts`，确认后续调用因 closed client 失败。
- [ ] 用内部状态查询或内部回调记录断连，避免把 public client 扩成新协议。新增调用在已知会话失效时等待一次握手；业务调用发送后绝不自动重试。
- [ ] 新增调用总预算包含握手与等待；已 aborted 调用立即拒绝，不为它单独发起重连。失败握手退避从 1 秒增加到封顶 30 秒，退避期快速 unavailable。
- [ ] 显式替换成功才更新重连目标；旧重连结果不能覆盖新目标；close 终止等待且回收过期连接。补失败握手、业务错误/取消不重连、替换竞争和关闭竞争测试。
- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts packages/node/test/bridge`、`pnpm build`，检查 diff 并提交本任务；报告红绿命令及结果。

## 任务 2：CLI 同代次恢复事务与依赖健康判定

**文件：** 新建 `packages/cli/src/runtime/recovery.ts`；修改 `packages/cli/src/runtime/supervisor.ts`、`packages/cli/src/runtime/ingress.ts`、`packages/cli/src/runtime/application.ts`；测试新增 `packages/cli/test/runtime/recovery.test.ts`、`packages/cli/test/command/recovery.test.ts`，扩展 `packages/cli/test/runtime/ingressrecovery.test.ts` 和 `packages/cli/test/runtime/application.test.ts`。

- [ ] 先写真实 Node kill 回归。临时应用至少包含一条 Go 路由、一条 Node 路由和带 Bridge 的业务请求；记录状态和 `.polyroute/current.json` 原始字节。

```ts
process.kill(initial.nodePid)
await eventually(async () => {
  await runtime.recoverGateway(current)
  expect((await fetch(base + '/node')).status).toBe(200)
})
const recovered = runtime.status(current)
expect(recovered.nodePid).not.toBe(initial.nodePid)
expect(recovered.gatewayPid).toBe(initial.gatewayPid)
expect(recovered.ingressPid).toBe(initial.ingressPid)
expect(recovered.generationId).toBe(initial.generationId)
expect(await readFile(pointerPath, 'utf8')).toBe(pointerBefore)
```

- [ ] `pnpm build` 后运行 `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/cli/test/command/recovery.test.ts`，确认当前代码持续 503/PID 不变。
- [ ] 实现纯健康门限与退避策略测试：退出立即恢复；存活进程必须至少 3 次连续失败且跨度至少 5000ms；成功清计数；退避为 1000、2000、4000、8000、16000、30000ms 并封顶。
- [ ] 在 Node→Gateway→Ingress 依赖顺序中分类故障；Node 失败时不累计 Gateway/Ingress 故障。单次健康慢响应不能杀进程。
- [ ] 启动同代次 Node 候选，验证身份后提交 Gateway reload 新 endpoint/token；确认前保留旧 Node 和候选。ACK 丢失记录同一 pending 目标并显式重提，不以四项相同业务身份替代进程选择证明。
- [ ] 存活但不健康 Gateway 用独立 Gateway/Node 候选配对；启动函数接受内部明确 Gateway 绑定，避免候选先切旧 Node Bridge。候选就绪后切 Ingress，确认后按 Go→Node 清理旧配对。
- [ ] Ingress 故障先重新提交当前具体目标；持久控制故障才有界重启入口。保持已有退出恢复和 preview.1 兼容路径。
- [ ] 扩展内部恢复结果或提供 readiness 状态，未收敛/退避期间 `tick` 不开始构建；rollback 在开始新切换前检查 pending。恢复成功后不吞掉源码编辑。
- [ ] 补同代次 reload/switch 丢 ACK、候选数量有界、失败启动退避、关闭中回收、依赖失败不连环重启、一次探测失败不换 PID 的测试。
- [ ] 定向执行 `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/cli/test/runtime packages/cli/test/command/recovery.test.ts packages/cli/test/command/bridge.test.ts packages/cli/test/command/handoff.test.ts packages/cli/test/command/integration.test.ts`，`pnpm build`，检查并提交。

## 任务 3：恢复预算、关闭收敛与文档

**文件：** 修改 `packages/cli/src/runtime/supervisor.ts`、必要的 `packages/cli/src/runtime/recovery.ts` 与 `packages/cli/src/runtime/application.ts`；扩展对应 runtime 测试；更新 `docs/runtime.md`、`docs/bridge.md`、`docs/progress.md`。

- [ ] 先写验证进程已报告 startup 但不退出的失败测试，断言恢复不会永久占用队列；再写 pending 恢复期间 close 的行为测试，断言所有已跟踪 PID 在关闭预算内结束。
- [ ] 启动继续遵循 20000ms 上限，控制请求保留独立超时；恢复尝试总预算 30000ms。用 AbortSignal 或明确 deadline 约束每一个 wait/启动/控制阶段，预算到期保留可能接流的 pending 候选，仅清理已确认未发布的候选。
- [ ] close 停止调度，取消/结束当前有界操作，按入口→Go→Node 清理所有已跟踪进程。退出兜底仍为单子进程 3000ms，不无限等待忽略取消的应用。
- [ ] 文档说明 Node 单独恢复、会话重握手与后续调用语义、健康失败门限、退避、ACK 未确认保留候选、非保证。文档不得声称 Supervisor 强杀接管或跨平台实测已完成。
- [ ] 执行 `pnpm check:structure`、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install`、`git diff --check`，逐项保存实际结果；失败先定位根因，不降低原有断言。
- [ ] 独立规格与质量审查整个恢复变更；修复发现后定向复审，提交可审查结果。

## 后续子项目

恢复验收后进入对称 Bridge 会话设计，保留 unary API、添加 bytes stream 与 Go→Node 调用；再进入稳定入口 TLS/HTTP2/HTTP3。后续设计必须记录具体进程绑定、流控、取消、证书和回滚语义，获得用户设计确认后实施。

# Go Bridge Stream 与反向调用实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在保持 v2 Node→Go unary 兼容的同时，引入能力协商 v3 对称 IPC、双向 bytes stream、Go→Node unary/stream 回调及稳定 Node 实例绑定。

**架构：** IPC v3 在旧 v2 socket 上承载控制调用、回调和 credit 流；新 Gateway 同时服务旧 Node unary 和 v3 Node。Node handler 注册表在 plugin ready 前冻结。Gateway 根据 Node 实例 ID 将反向调用绑定到当前请求捕获的具体 Node session。Go route 文件通过应用自有 helper 使用结构接口，不引用生成路径或新增 SDK。

**技术栈：** TypeScript/Node 24、Go 1.26、Fastify 5、ReScript 12、UDS/Named Pipe、Vitest 与生成的真实 Gateway 集成测试。

**已批准规格：** `docs/superpowers/specs/2026-12-14-go-bridge-streams-reverse-design.md`（2026-12-14 用户确认）。

**2026-12-15 执行进度：** 任务 1–6 的实现已落在 codex/bridge-v3-20261215，包含 Go 文件路由 helper、实例绑定、恢复和 ReScript 真正互通。任务 7 的 Windows 最终全仓回归、十包打包与仓库外安装已通过；全仓 108 个文件、909 项通过、6 项条件跳过。Linux/macOS、Go -race 和最终独立审查仍须另验。原分步清单保留作为验收索引，实际执行证据和未执行边界见[本地验证记录](../specs/2026-12-15-bridge-v3-results.md)。

---

## 文件职责与全局约束

- `packages/shared/src/bridge/ipc/frame.ts`、`packages/go/templates/gateway/ipc_frame.go`：v2/v3 frame identity、长度限制、类型校验、互操作向量。
- `packages/shared/src/bridge/ipc/connection.ts`、`packages/go/templates/gateway/ipc_server.go`：协商的固定 capability、session identity、单 writer 和状态验证。
- `packages/node/src/bridge/ipc/client.ts`、`queue.ts`、`connection.ts`：v3 双向 correlation、handler/stream 调用、信用与有界 writer。
- `packages/node/src/bridge/runtime.ts`、`runtime/create.ts`：managed facade 的 reverse registry、ready 前 freeze、节点会话重绑。
- `packages/go/templates/gateway/ipc_server.go`、`main.go`、`control.go`：Go→Node peer 查找、context pin、Control/activate/reload 的 `nodeInstanceId`。
- `packages/go/src/gateway/bridge.ts`、`generate.ts`、配置解析和 Go registration 模板：用户 Go API 的编译检查与冻结 registry。
- `packages/cli/src/runtime/supervisor.ts`、`generation/build.ts`、`packages/shared/src/startup/index.ts`：每个 Node child 的随机 ID、私有握手、候选 ACK 与 immutable generation 边界。
- `packages/rescript/bindings/PolyRouteGo.res` 与真实编译/集成测试：保持薄的类型绑定。

v2 unary 保持原签名、1 MiB payload、64 wire-in-flight、8 MiB payload credit、8 MiB writer、取消错误和 Protobuf opaque bytes 语义。使用不同 frame version，绝不把 v2 kind 新含义复用进旧版本。新旧请求不重试/重放；Go callbacks context 没有 pinned session 就 unavailable。流只传 bytes，不支持 schema registry、event bus、持久续传或跨 Node 迁移。Stream 每方向初始授信/单块 64 KiB，每 session 最多 32 stream，每 Gateway 64 stream，session buffer/writer 界限按规格执行。所有任务先 RED 后 GREEN，Go/Node `go.mod/go.sum/go.work/go.work.sum` 均不编辑。

## 任务 1：跨语言 v3 frame 与 capability 协商

实施兼容细节：启动连接描述继续使用现有严格的 `protocolVersion: 2` 结构，表示兼容的本机 endpoint/凭证合同；wire version 在新 socket 的 HELLO/ACK 中协商，不能为增加字段破坏旧 Node parser。新版 Node 优先发 v3 HELLO；仅 unary 且握手尚未发送任何业务请求时，可在旧对端关闭连接后重新打开 socket 以 v2 握手。需要 reverse/stream 的会话禁止此降级。握手重试不重放业务请求。v2 编解码默认行为与既有 golden bytes 保持原样，v3 使用显式版本入口。双方固定向量存放于 shared test fixtures，并由生产 Go template 测试 harness 复制读取；不要误测单独的 PoC 实现。

本任务验证声明的 capability 要求和协议握手。涉及注册 API、ready freeze、Go register 的候选 ready 矩阵，分别在任务 2、4、5 的真实应用验收中完成。具体 kind 数值、READY/catalog 状态以及双方严格字段校验在编码前写入共享协议常量和测试向量；不修改已批准的公开 API 或限额。

Stream 的 END（kind 11，无 metadata）或 ERROR（mode 2）由被调用方发出；发起方收到终态后回 END（kind 11，metadata 严格为 `{ack:true}`）。被调用方在收到 ACK 前保留记录，以校验交错抵达的 CREDIT/CANCEL；同一方向重复终态仍为协议错误。正常 EOF/HALF_CLOSE 不能替代终态确认。发起方应等待原生 Duplex 完整结束（例如 `finished(stream)`），只读侧迭代结束仅表示该侧 EOF。

**文件：** 修改 `packages/shared/src/bridge/ipc/frame.ts`、`connection.ts`、启动 parser/type；修改 `packages/go/templates/gateway/ipc_frame.go`、`ipc_server.go` handshake；测试扩展 `packages/shared/test/bridge/ipc/frame.test.ts`、`connection.test.ts`、Go frame tests。

- [ ] 先写共享的 v3 frame 对照向量：hello capability、奇数 Node call ID、偶数 Gateway call ID、DATA/CREDIT/HALF_CLOSE/CANCEL；沿用所有 v2 bytes 向量。

```ts
expect(encodeIpcFrame({ version: 3, kind: CALL_NODE, mode: 'bytes', requestId: 1n, ... }))
  .toEqual(nodeCallV3Fixture)
expect(() => decodeV2Frame(nodeCallV3Fixture)).toThrow(/version/i)
expect(() => decodeIpcFrame({ ...frame, version: 2, kind: STREAM_DATA })).toThrow()
```

- [ ] 用 `pnpm exec vitest run --config vitest.config.ts packages/shared/test/bridge/ipc/frame.test.ts` 和 Gateway IPC frame 单测确认新断言在 kind/version=1..6/v2 only 实现上失败。
- [ ] 明确定义 v3 frame version、HELLO capabilities、ack identity、direction ID parity、metadata/payload/chunk 上限和未知 kind 的 terminal protocol 行为；保持 v2 decoder/encoder byte compatible。
- [ ] Go/TypeScript 互相消费同一组固定文件向量；新 Gateway 依据 protocol version 分流。v2 只含原 unary；v3 capability 缺失时 reject 而非猜测。
- [ ] 加入能力矩阵测试：new Node ↔ v2 Gateway 仅 unary 成功；new Node 注册 reverse/stream ↔ v2 Gateway 在 ready 前失败；new Gateway v2 unary 与 v3 完整会话均成功。
- [ ] 运行 shared、Go bridge frame/handshake 定向测试、`pnpm build` 与结构检查，提交。

## 任务 2：Node handler registry、双向 unary 和 Duplex stream

**文件：** 修改 `packages/node/src/bridge/ipc/client.ts`、`connection.ts`、`queue.ts`、`runtime.ts`、`packages/node/src/runtime/create.ts`；测试新增或扩展 `packages/node/test/bridge/ipc/v3.test.ts`、`stream.test.ts`、`facade.test.ts` 和 plugin/runtime ready 测试。

- [ ] 先写 failing local socket test：v3 client 注册 Go 回调 handler；peer 发偶数 ID JSON/bytes CALL，Node returns matching response；Node 同时奇数发 Go call，响应可乱序配对。
- [ ] 先写 failing duplex test：双方交错 DATA，大于 1 MiB，总缓冲受限；读取后才返还 CREDIT；`Duplex.end()` 发仅单方向 HALF_CLOSE，远端仍可写。
- [ ] 注册 API 扩展到已有 facade：`callJson/callBytes` 保持，新增 `stream(name, options)`、`registerJson/registerBytes/registerStream`。注册仅在 plugin init 允许，Fastify runtime ready 前 freeze；duplicate/mode conflict/frozen registration 拒绝候选。
- [ ] 实现 session-local 奇偶 ID、双方向 pending map、Node handler concurrency、Go call dispatch，使用单 socket writer；每方向 64 KiB credit、64 KiB chunk、32 streams/session、session 8 MiB buffer/writer，控制/CANCEL 有独立配额。
- [ ] cancel/timeout/AbortSignal 传播为 CANCEL；queued call 立即释放 credit，sent call 不重放且保留 wire accounting 至终结；transport EOF 与业务 stream EOF 区分。
- [ ] 增加慢消费者、取消时控制帧不被 DATA 卡住、重复 CREDIT/half-close/终态、迟到响应、未知 ID、接收超限关闭 session、handler exception 分类测试。
- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts packages/node/test/bridge`、`packages/node/test/runtime`、`pnpm build` 和结构检查，提交。

## 任务 3：Go 双向 session server、流控与调用 context

**文件：** 修改 `packages/go/templates/gateway/ipc_server.go`、`ipc_frame.go` 与必要的生命周期/registry 文件；测试新增 `packages/go/test/gateway/bridge-v3.test.ts` 与 frame/session 测试。

- [ ] 先写真实生成 Gateway + Node IPC client 集成 RED：Go HandleJSON 响应 Node call；Go `CallNodeJSON` 反向回调 Node 注册 handler；双侧同时并发且故意乱序完成，不错配 ID。
- [ ] 再写真实 duplex integration：Go handler 接收 `io.Reader`、向 `io.Writer` 写 bytes，以 `closeWrite func() error` 发 half-close；Node 反向读取到 EOF 后仍可回复。
- [ ] Go session 保存 Node process ID、session ID、单 reader、单 writer、请求表与 stream credit；全部共享并发/内存额度在 Gateway 多 session 间有界。Go callback only 用显式 pinned session，peer 不存在、未 ready 或 generation 已退役返回 unavailable。
- [ ] Node→Go context 固定发起 Node session；Go HTTP route 在捕获 runtimeState 时固定当前 nodeInstanceId。runtimeState 替换不影响已开始的旧请求；旧 session 断开时 fail closed，不跨 Node 转发。
- [ ] 实现 Go CREDIT 只在 handler 实际读取消费数据后归还；Write 被 64 KiB credit backpressure；CANCEL/timeout 同步 context；Go global/session pool 独立双向配额，避免回调占满 Node inbound 执行槽。
- [ ] 测试单 session/全进程过载、忽略 cancellation handler、bounded shutdown、panic mapping、partial frame/EOF、不能无限 wait `Read`，并核对 supervisor 3 秒 stop budget。
- [ ] 运行真实 Go/Gateway IPC 定向测试和所有 Go Bridge tests，`pnpm build`、结构检查，提交。

## 任务 4：应用 Go 注册入口与文件路由 helper

**文件：** 修改 `packages/go/src/gateway/bridge.ts`、`generate.ts`、配置类型/解析、`registration.ts`、Gateway 模板 `registration.go`；测试扩展 `packages/go/test/bridge/registry.test.ts`、`gateway/bridge.integration.test.ts`。

- [ ] 写失败 build/discovery tests：配置 `gateway.bridge.register: [{package,function}]` 但注册函数签名错、重复 operation、JSON/bytes/stream 错 mode、函数向 plugin 做初始化副作用、只配置 register 没 operations 时缺少 IPC server。
- [ ] 保留 `operations` 原 `func(context.Context, []byte) ([]byte,error)` 不变；注册入口接受结构 Registrar 的 `HandleJSON/HandleBytes/HandleStream/CallNodeJSON/CallNodeBytes/CallNodeStream`，流形态使用 `io.Reader/io.Writer/closeWrite func() error`。
- [ ] 注册函数返回 error；catalog 在 discovery/check 阶段执行但不出站调用，收集后与正式 Gateway registry 按 method set、handler signature、operation name/mode/capability digest 对账。错误在 candidate `ready`/publish 前报告。
- [ ] 生成器按原 Go import closure 运行，构建 framework wrappers；不写/改用户 module/workspace，不将 `.polyroute` staging 路径放入 Go import path。Bridge listener 存在条件改为 `operations` 或 `register` 任一非空。
- [ ] 提供应用自有 `internal/bridgeclient` helper 示例和 integration fixture。helper 安装只读 registrar，不缓存 Node endpoint/token；`CallNodeJSON(ctx,...)` 从请求 context 找 pinned peer；后台 context 返回 unavailable；不同候选 Gateway 进程独立。
- [ ] 测试同名 Go/Node operations可分属接收方向；每方向本地重复被拒；相同 method/body context 跨 file route/Go register 可共享 helper；注册过程中不允许外部副作用执行。
- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts packages/go/test/bridge packages/go/test/gateway/bridge.integration.test.ts packages/go/test/gateway/startup.test.ts`（实际现有文件路径为准），`pnpm build` 和结构检查，提交。

## 任务 5：Node instance 身份、ready freeze 与更新/恢复绑定

**文件：** 修改 `packages/cli/src/runtime/supervisor.ts`、`runtime/node.ts`、`packages/cli/src/generation/build.ts` 类型、`packages/shared/src/control` 和 startup schema、Gateway `main.go/control.go` 与 Node startup; 测试扩展 `packages/cli/test/command/bridge.test.ts`、`handoff.test.ts`、`packages/go/test/gateway/ingress.test.ts`。

- [ ] 先写多 Node session RED：一个 Gateway 同时有旧/候选 Node session，active runtimeState 指到旧时 Go callback 到旧；reload acknowledged 后新 HTTP 请求 callback 只到新 Node；早先旧请求之后的 callback 仍到旧 Node。
- [ ] Supervisor 为每个 Node child 产生 CSPRNG instance ID，私有 launch/Node startup/Bridge HELLO/reload/activate 全程传递；该 ID 不进入 public manifest identity，也不替代 `nodeArtifactId`。
- [ ] Node 先注册 plugin reverse handlers、通过 callback catalog/ready frame freeze，再报告 readiness；Gateway 只有精确实例与 capability ready 后才能将其写入 runtimeState。
- [ ] Node-only rollout 原子更新 Node endpoint/token/nodeInstanceId 与 route manifest。只在收到具体 reload 和 Ingress switch ACK 后 retire 旧 Node session；ACK 丢失保存 pending target，重复提交相同 instance，不以 generation readiness 身份相等当作 switch 成功。
- [ ] Gateway 崩溃/Node reconnect 重用同 Node instance ID 但生成新 session ID，重发 frozen handler catalog；旧活动请求失败，不重放、不回调新 session。
- [ ] 测试 failed handshake、reverse handler mismatch 阻止 ready、rollback 重绑旧代、candidate close、旧 callback不跨代、Gateway same artifact恢复。
- [ ] 运行 CLI/Gateway真实更新、rollback和bridge集成回归，`pnpm build`、结构检查，提交。

## 任务 6：ReScript binding 与端到端矩阵

**文件：** 修改 `packages/rescript/bindings/PolyRouteGo.res` 及真实应用 fixture/tests；更新 `docs/bridge.md`、`README.md`、`docs/streaming.md`。

- [ ] 先以应用实编的 ReScript test failing 编译 call stream / register callback bindings，证明没有外部 server 实现 ReScript adapter。
- [ ] 实现薄 bindings：Node stream 提供 async open/write/end/read/cancel；注册 callback 使用 ReScript `Promise`/`JSON.t`/`Uint8Array`，不复制另一套 flow state machine。
- [ ] 通过真实 Gateway 的 ReScript→Go stream、Go→ReScript callback 和 Protobuf opaque bytes interoperability；CLI `dev`/Node-only reload/Go update/rollback 中旧流固定旧 Node instance。
- [ ] 文档列出 legacy v2 unary feature matrix、v3 requirements、配置、对称调用、文件 route helper 示例、信用/限流、half-close、错误/取消/重连和不支持的场景；删除 Bridge streaming “未来计划”旧说法。
- [ ] 运行所有 Bridge Go/Node/ReScript/CLI 定向测试及 `pnpm build`、`pnpm typecheck`、`pnpm check:structure`。

## 任务 7：恢复与多平台最终验收

**文件：** 全仓测试、最终 specs/plan progress 文档。

- [ ] 运行 `pnpm test`、`pnpm verify:packages`、`pnpm verify:install`、`git diff --check`；保留 v2 exact frame bytes 和安装兼容基线。
- [ ] Windows Named Pipe ACL/关闭/背压/反向调用真实进程验收；Linux/macOS UDS 权限清理和 Go `-race` 在对应原生机器执行并记录。未跑的平台不标为通过。
- [ ] 独立完整分支审查协议状态机、session pin、身份绑定、credit释放与排空；任何 critical/important finding 先修复并定向复审。

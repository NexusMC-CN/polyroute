# Go Bridge 阶段 B 实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 逐任务执行；独立评审先检查规格再检查质量。执行前读取对应全局工作流；每个行为先测试失败再实现，最终运行验证命令。

**目标：** 将已测 IPC 方向收敛为生产模块，保持原运行时工作，给阶段 C 提供可接入且有容量保证的 JSON/bytes 客户端及 Go 分发器。

**架构：** shared 拥有 v2 帧/连接契约，node 拥有有界客户端，go templates 拥有平台传输及处理器调度。B 采用独立测试宿主编译模板；生成器、CLI、Fastify facade 的正式切换属于 C。

**技术栈：** 现有 TS/Go/Vitest；Windows 显式固定 go-winio；本地 UDS/Named Pipe，不增包、不加 codec 依赖。

**状态：** 阶段 B 五项任务已完成，见[实现与验证结果](../specs/2026-12-12-go-bridge-ipc-production-results.md)。阶段 C 尚未执行；生产仍使用原 HTTP Bridge。Unix 实跑和 Go race 的环境限制分别记录，A 的性能证据仍只适用于原报告源版本和平台。

## 工作区及不变项

从当时实际开发分支检查 HEAD/status 后开始；存在隔离工作树可直接沿用，另建时在 `E:/CodexTrees/<name>/polyroute` 并关联当前聊天。不能把原目录的未提交 control.go 带入。每个任务只提交自己的源、测试和证据。十包名称及公开路由协议不变；v1 parser、现有 HTTP request、生产启动暂不切换，不得建立隐式降级路径。

## 文件边界

| 文件 | 职责 |
| --- | --- |
| `packages/shared/src/bridge/ipc/frame.ts` | v2 常量、原始帧编码/增量解码 |
| `packages/shared/src/bridge/ipc/connection.ts` | 严格解析本地 endpoint 和实例身份 |
| `packages/shared/test/bridge/ipc/frame.test.ts`、`connection.test.ts` | 固定向量、长度、地址和身份边界 |
| `packages/node/src/bridge/ipc/connection.ts` | 连接/握手、两端读写预算 |
| `packages/node/src/bridge/ipc/client.ts`、`queue.ts`、`json.ts` | 调用 API、分离容量状态、有界输入 |
| `packages/node/test/bridge/ipc/client.test.ts`、`queue.test.ts`、`ownership.test.ts` | 队列/取消/快照/断线和真实传输 |
| `packages/go/templates/gateway/ipc_frame.go`、`ipc_json.go`、`ipc_transport_windows.go`、`ipc_transport_unix.go`、`ipc_server.go` | 模板模块与跨语言 JSON 域校验，不在 B 接入 main |
| `packages/go/test/poc/bridge/production.test.ts` | 临时 Go module 编译模板及 Node 客户端互操作 |

Go 模板文件使用下划线以保留 Go OS 文件后缀；TS 文件遵守现有 feature folder 规范。若单文件变复杂，按状态职责拆分，不能创建第十一个 workspace 包。旧 fixture 保留为可复现实验，不成为生产代码 import 来源。

## 任务 1：共享帧与本地连接契约

- [x] 新建上述 shared 测试，固定 HELLO、bytes REQUEST、ERROR 字节；每个切点和多个合帧均验证。长度声明超限须在分配前失败，reserved/version/mode/kind、BOM、截断 EOF 均失败。

```ts
const frame = { kind: 3, mode: 1, requestId: 1n, metadata: { operation: 'echo.bytes', timeoutMs: 100 }, payload: Uint8Array.of(0, 255) }
const wire = encodeIpcFrame(frame)
for (let n = 0; n <= wire.length; n++) {
  const reader = createIpcFrameDecoder()
  expect([...reader.push(wire.subarray(0, n)), ...reader.push(wire.subarray(n))]).toEqual([frame])
}
```

- [x] 运行 `pnpm exec vitest run packages/shared/test/bridge/ipc`，确认缺少实现的预期失败。
- [x] 实现 `encodeIpcFrame`、`createIpcFrameDecoder`、`parseIpcBridgeConnection`。连接字段为 protocolVersion=2、path、token、gatewayArtifactId 和固定容量配置；拒绝额外字段/TCP/远程 pipe。保留 v1 类型与解析器。
- [x] 重跑新目录及 `packages/shared/test/bridge`，全部通过后做规格/质量评审并提交。

## 任务 2：队列、字节所有权和 JSON 边界

- [x] 写队列测试，验证等待 256、wire 64、拥有字节 8 MiB 三个独立限制；queued 取消不产生 CANCEL，sent 取消保留 wire 信用到终结响应；重复终结不能双释放。为快照定义如下行为：

已发送请求的 payload 信用同样保留到终结响应。新增实际大消息测试：本机 write callback 已触发但服务端尚未响应时，不能因 writer 额度释放而继续无限发送；收到终结响应后才允许 FIFO 中的下一项。写预算和调用信用用两个独立、幂等的释放操作，不能混用。

```ts
const source = Uint8Array.of(9, 0, 255, 8).subarray(1, 3)
Object.defineProperty(source, Symbol.iterator, { value() { throw new Error('must not execute') } })
const call = client.callBytes('echo.bytes', source)
source.fill(7)
expect(await call).toEqual(Uint8Array.of(0, 255))
```

- [x] 运行 `pnpm exec vitest run packages/node/test/bridge/ipc/queue.test.ts packages/node/test/bridge/ipc/ownership.test.ts` 确认预期失败。测试宿主使用真实局部 stream，不以测试专用状态方法污染公共客户端。
- [x] 实现 queue 状态机、内建 typed-array 快照及 plain JSON 编码；JSON 在容量不足时提前拒绝，拒绝可执行访问器及不稳定 backing storage。不得保存原对象等待以后序列化。
- [x] 加入预先 abort、编码后超时、回调晚于响应、返回 buffer 生命周期测试；重跑新测试并评审提交。

## 任务 3：Node 连接、握手和两端读写时限

- [x] 用本地 Node server 写失败测试：错误 token/artifact/nonce/session、ACK 后非法响应、静默空闲、首字节后 trickle、写停滞、关闭与 error 竞态。空闲超过 2 秒仍可调用，半帧超过 2 秒必须关闭。
- [x] 运行 `pnpm exec vitest run packages/node/test/bridge/ipc/client.test.ts` 确认红灯。
- [x] 实现内部 `connectIpcGoBridge` 返回 JSON/bytes/close。保持单条连接、单 writer；握手完成再提供调用；ID 耗尽关闭；无自动重连/重放；待 C 再导出稳定 facade。
- [x] 对已经取消的请求保留最小 wire 记录直到终结或断线，错误 kind 严格区分。关闭时解除监听器/定时器并终结等待项；运行全部 Node bridge 测试、类型检查，评审并提交。

## 任务 4：Go 模板传输和编译注册分发器

- [x] 用临时应用测试宿主将模板和显式 registry 编译在同一 Go module；新增未知操作/错模式/重复 ID、64 个乱序响应、panic、slow reader、未握手连接上限测试，确认旧宿主尚不具备这些能力而失败。
- [x] 实现 Go 固定帧与私有端点、HELLO/ACK、单 writer。应用宿主显式依赖 go-winio；构建使用 `-mod=readonly` 并对 go.mod/go.sum/go.work 做前后 hash。禁止修改用户模块文件。
- [x] 分发前验证 operation/mode/JSON；执行/请求槽在 handler 真正返回时释放，响应限长。忽略 context 的 handler 用测试可控阻塞点维持执行；取消后第二连接发 echo 必须 overload，解除阻塞后恢复。

```ts
await waitUntilExecuting(64) // 测试宿主经受控诊断操作观察真实执行数
controllers.forEach(controller => controller.abort())
await Promise.all(cancelledCalls)
await expect(second.callBytes('echo.bytes', new Uint8Array())).rejects.toMatchObject({ kind: 'overload' })
await releaseHandlers() // 测试业务能力，不属于框架公开 operation
expect(await second.callBytes('echo.bytes', Uint8Array.of(1))).toEqual(Uint8Array.of(1))
```

- [x] 运行 `pnpm exec vitest run packages/go/test/poc/bridge/production.test.ts`；Windows 实查 ACL/本机限制/占名失败，Unix 具备实际系统时验证 0700/0600 和清理，否则只记录 cross-compile。评审并提交。

## 任务 5：跨语言状态机回归及阶段 C 输入

- [x] 给同一真实 Go 宿主增加测试：大小消息混合、取消风暴、断线时所有 Promise 失败、旧实例迟到响应不能完成新实例调用、队列耗尽后恢复。先逐项确认行为缺失或测试能在有意退化实现下失败，再恢复实现。
- [x] 运行所有 `packages/shared/test/bridge`、`packages/node/test/bridge`、`packages/go/test/poc/bridge` 测试；运行 `pnpm test`、`pnpm typecheck`、`pnpm build`、`pnpm check:structure` 和 `git diff --check`。如 B 更改包导出/分发，则另运行 `pnpm verify:packages` 与 `pnpm verify:install`。如无 C 编译器，race detector 记录为未运行，不把普通 Go test 写成 race 通过。
- [x] 重复 A 的小消息/大消息及混合负载抽样，列清实际源版本、admission、排队时延和错误率；性能不得覆盖容量正确性。
- [x] 写阶段 C 的具体切换计划，覆盖 generator registry、startup v2、CLI rebind ACK、Fastify 启动顺序、ReScript binding、旧 request 配置迁移诊断、Node-only/Go update/recovery/rollback 黑盒验收。B 到此完成；尚未执行 C 时明确说生产仍是原通道。
- [x] 独立规格/质量评审、核对未更改原目录用户文件，提交验证记录。未经用户授权不推送、创建 PR 或合并。

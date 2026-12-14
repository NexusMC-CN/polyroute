# Go Bridge 流式与反向调用设计

日期：2026-12-14。项目基线：`c93f4836e0b686ca23a49d5b40acf1b652b88727`。

## 目标

扩展目前生产的 Go Bridge，使 Node 和 Go 可以在同一个受认证本机 IPC 会话中发起请求、处理反向回调、传递有界 bytes stream。保留现有 Go unary handler 签名、Node `callJson` / `callBytes` API、Windows Named Pipe / Unix UDS、无 HTTP 回退、immutable Gateway artifact 和 Node-only 不重建 Gateway 的约束。

JSON、Protobuf 等 schema 继续由应用编解码；PolyRoute 管理 operation、会话身份、deadline、取消和流控，不注册应用 schema 或消息总线。

## 方案和选择

1. **推荐：能力协商的对称本机 IPC 会话。** 同一会话承载现有 unary、stream、Go→Node 和 Node→Go 调用；按 Node process identity 固定反向目标。少维护一套网络服务和凭证，升级仍保持 Node-only 兼容。
2. **分开的入站与回调 transport。** 每方向有独立 listener 和控制面，故障与配额分离，但需要重复认证、生命周期、端点切换和恢复状态。
3. **保持 unary 并用文件/HTTP 拼接模拟 stream 或回调。** 会破坏取消、背压、在途调用和代次绑定语义，且增加应用状态管理。

采用方案 1。JSON/bytes unary 的公开调用方式和 Go 函数签名保持不变。新功能是显式注册；未注册或旧对端不支持时明确失败。

## transport 与兼容性

当前 v2 帧固定 magic/version、kind 1–6 与严格 HELLO/ACK 字段。不得让旧帧被静默解释为新语义。引入 v3 framing/version 和 HELLO/ACK capability 列表，24 字节 framing 布局可复用，但字段、类型范围、合法状态由版本定义。

新版 Gateway 同时接收 v2 unary 会话和 v3 完整会话；新版 Node 优先协商 v3。若对端只有 v2，且应用只调用现有 unary API，则允许 v2。Node 注册了 handler 或 Go Gateway 注册了 v3 reverse/stream capability 时，不兼容必须在候选 `ready` 前失败；禁止静默降级、把调用发成公网 HTTP 或提交候选。

新协议的 feature set 固定为 `unary-json`、`unary-bytes`、`reverse-json`、`reverse-bytes`、`stream-bytes`。首版不做任意 codec/schema 插件。operation name、mode 和每侧 handler registry 在 ready 前校验、冻结；重名、同名跨向冲突、不匹配 mode 都是候选启动错误。

## 对外调用形态

Node 继续使用 `callJson(name, value, options)`、`callBytes(name, bytes, options)`；新增 `stream(name, options): Duplex`。应用可以给 Go 调用注册：

```ts
app.polyrouteGo!.registerJson('catalog.lookup', async (input, { signal }) => lookup(input, signal))
app.polyrouteGo!.registerBytes('image.decode', async (input, { signal }) => decode(input, signal))
app.polyrouteGo!.registerStream('archive.read', async (stream, { signal }) => {
  await pipeline(source, stream, { signal })
})
```

注册只允许在托管 Node Runtime 的应用插件初始化期间；在 `runtime.ready()` 前冻结。重复名、模式冲突、冻结后注册和嵌入模式不支持此能力时明确报错。注册是声明行为，不在 discovery 或 handler 注册期间出站调用。

应用配置保留既有 `gateway.bridge.operations`；新增 `gateway.bridge.register` 指定 Go 注册入口。该入口使用标准 context/io、Go 结构接口，无需 SDK 或引用 `.polyroute` / 随机生成 Go 包路径：

```go
type Stream interface {
    io.Reader
    io.Writer
    CloseWrite() error
}

func RegisterBridge(r interface {
    HandleJSON(string, func(context.Context, []byte) ([]byte, error)) error
    HandleBytes(string, func(context.Context, []byte) ([]byte, error)) error
    HandleStream(string, func(context.Context, io.Reader, io.Writer, func() error) error) error
    CallNodeJSON(context.Context, string, []byte) ([]byte, error)
    CallNodeBytes(context.Context, string, []byte) ([]byte, error)
    CallNodeStream(context.Context, string, io.Reader, io.Writer, func() error) error
}) error {
    return r.HandleJSON("quote", Quote)
}
```

内嵌接口可在用户自己的 Go package 定义并用于函数签名；生成器校验 method set 和 signature。现有 `func(context.Context, []byte) ([]byte, error)` operation 无需改写。

Go 文件路由通过应用自有稳定 helper package（例如 `internal/bridgeclient`）使用反向调用：helper 定义自身最小结构接口；已配置的 `RegisterBridge` 将它的 outbound facade 安装到该 package；路由调用 `bridgeclient.CallNodeJSON(r.Context(), ...)`。helper 不缓存 Node endpoint、凭证或连接；实例选择从当前 request context 解析。没有 Node peer 的后台 context 明确返回 unavailable。每个 Go Gateway 进程内 install 一次且只读；不同候选/发现/正式进程彼此隔离。纯代码注册路由可直接从捕获的 helper 使用同一接口。

Node 与 Go 注册的 inbound handlers 只在 Node 当前 plugin scope 和 Go 当前 Gateway process 内有效。CLI build discovery、candidate validation、rollback 和正式 Node 进程可能重复初始化；每个实例的注册表独立，注册声明不能依赖只执行一次的外部副作用。

## 实例绑定与代次切换

每个 Node child 都由 Supervisor 生成随机、不可复用的 `nodeInstanceId`；它区别于 `nodeArtifactId` 和 `generationId`，后两者在同一代次恢复时不会改变。

Node 在私有启动消息和 Bridge HELLO 中携带该 instance ID；Gateway session 将认证 session 与 instance ID 绑定。Gateway `runtimeState` 在 activate/reload 时保存明确选中的 `nodeInstanceId`。

- 公网 Go request 捕获一个 runtimeState；其反向调用只使用该 state 固定的 `nodeInstanceId`。
- Node 发起 Go operation 时，Go handler context 固定发起该 Node IPC session；由此产生的反向调用返回同一 Node session。
- 两种情形都不选择“最近连接”、不在失败时回退到另一个 generation/Node，不把在途调用移交或重放。
- Node-only 更新期间新旧会话可以并存；候选进入 Gateway runtimeState 前不接收公网 Go handler 的回调。Ingress 切换后，新请求用新 instance ID；已在途旧请求继续绑定旧 Node。
- Gateway artifact 兼容性身份保持独立；反向调用目标是 Node process 身份，不因 Node-only 更新强制重建 Go Gateway。

## Stream、背压与生命周期

首版 stream 只承载 opaque bytes。Node `Duplex` 与 Go `io.Reader`/`io.Writer`/`closeWrite func() error` 表达全双工逻辑流，避免用户定义的命名接口在函数参数处妨碍 Go 类型兼容。`closeWrite()` 发送该方向 HALF_CLOSE，另一方向仍可读取和发送；不能以关闭整个 Named Pipe/UDS socket 实现半关闭。单向源端 EOF 产生 HALF_CLOSE；只有协议终态才表示 stream 成功结束，底层 IPC EOF 表示整个会话失败。

协议包括 OPEN/CALL、RESULT、ERROR、DATA、CREDIT、HALF_CLOSE、CANCEL 和终止帧。每个会话的 Node 发起请求使用单调递增奇数 ID，Gateway 发起请求使用单调递增偶数 ID；ID 不得复用，stream 复用其 OPEN 请求 ID，ID 只在会话内有效。无效方向、重复终止、超出授信的数据和未知 ID 关闭会话并返回 protocol 错误。

每条流双向各自授信。首版每个方向初始 window 和单 DATA chunk 上限均为 64 KiB；应用消费后才归还信用。每 session 最多 32 条活跃流，每 Gateway 最多 64 条 Bridge 流；控制帧和 CANCEL 预留独立有界 writer 容量，不允许 DATA 排队阻塞取消。单 session 所有未消费 payload 与等待发送数据合计最多 8 MiB；达到配额明确 overload/终止对应新调用。

单流单 writer、可并发一个 reader 和一个 writer。cancel 与 timeout 协作式传播到 Go context/Node AbortSignal；被取消的业务副作用不回滚。sent 调用不得自动 retry/replay。等待队列计入相同 deadline；新候选身份认证不改变正在失败的请求。停止时拒绝新请求、取消活动调用、有限排空，再按已有 Supervisor 预算关闭会话；忽略 context 的 handler 仍由进程关闭预算兜底。

Unary 继续使用现有 1 MiB 单向 payload、最多 64 wire-in-flight、8 MiB payload credit/8 MiB writer 的生产预算。Stream 累计长度可超过 unary 上限，但同时未消费 buffer 严格有界。不能把 OS socket `drain` 当作远端应用消费信用。

Go callbacks 可并发执行；注册表冻结后只读。一个 Go handler 发起 Node 回调时使用 request-pinned session id；没有关联 Node 请求的后台作业不可发起回调。公开 HTTP Go route 的反向调用使用该请求进入时捕获的 runtimeState。

## 错误与取消

保留当前 GoBridgeError 分类，补充或沿用 protocol/unavailable/timeout/cancelled/overload。JSON 仍按当前无损 plain JSON 契约检查；bytes 是调用者 schema 编码。Node handler exception 和 Go handler error 映射 business，不把任意内部 error 文本写入会话。取消立即使调用方 promise/stream 终结；迟到终态在会话校验后丢弃或按协议收敛，不能释放其他调用的信用。

显式连接失败可对后续新调用重新认证；在途 unary/stream 始终失败且不移交。候选 handler 不兼容或 capability 不符必须在提交 Manifest/Ingress target 前阻止发布。

## 验收

- 相同 v2 JSON/bytes 测试和现有生产客户端通过；Node-only 更新复用 v2 Gateway 时 unary 正常。
- 新对端的 v3 capability 向量一致；无能力的旧 Gateway 不能让已注册 reverse/stream Node candidate ready；不得访问公网 HTTP fallback。
- Node→Go、Go→Node unary JSON/bytes 双向都通过真实 IPC 与真实 Go/Node handler；重复、非法和模式冲突在 ready 前拒绝。
- 同一 session 两端同时发起 unary；并行乱序响应不串包；helper 背景 context 未绑定时拒绝。
- Go route 与 Go Bridge handler 的反向请求都到各自 pinned Node instance。Node-only 旧/候选并存和切换中断言无回调跨实例；旧 callback 失败时不转发到新 Node。
- 三种方向的 stream 覆盖 >1 MiB、交错 DATA、双向并发、两侧独立 half-close、慢消费者、消费后授信、共享内存上限、控制帧公平、cancel/timeout、终态迟到、断连与 shutdown。
- Protobuf bytes 互操作保留；ReScript bindings 通过真实编译及双向 unary/stream 测试，若暴露新能力。
- Windows Named Pipe ACL、Linux/macOS UDS 权限和 socket 清理及 Go race 在对应 OS 真机运行；Windows 结果不能替代 Linux/macOS 实测。
- 十个 JS 包名不变；用户 go.mod/go.sum/go.work/go.work.sum byte-for-byte 不变。

## 不在本规格内

不实现消息 schema registry、任意 codec 插件、Pub/Sub/event log、持久 stream resume、exactly-once、跨 Node 进程连接迁移、自动业务副作用回滚。非 HTTP 关联背景任务不能选择“最近 Node”；后续若需 durable job callback，另设显式目标 identity 与业务重试语义。

# Go Bridge 本地 IPC 重构评估

日期：2026-12-12。状态：已按用户后续澄清收敛职责；供第一阶段 PoC 和开发规划使用，wire ABI 与生产迁移尚未实现或测量。

## 结论

建议重构当前业务 Bridge 的传输和消息协议，保留现有编译、启动、凭证、Fastify 集成、代次发布和回滚机制。目标是一个进程间数据交换入口，而非另一个业务框架。

推荐方案：Linux/macOS 使用 Unix Domain Socket，Windows 使用 Named Pipe；连接上运行有边界的二进制帧协议，公开接口收敛为默认 JSON 与不透明字节两种。Protobuf 由应用使用 npm 包及 Go 库完成编解码，通过字节接口直接往返。TS、ReScript 和 Node 插件使用同一个 Node 客户端。Go 处理器继续编译进现有 Gateway，不增加 Go Worker。

GraphQL 保留在 Fastify/npm 插件层。它不是与 JSON、Protobuf 并列的编码格式，也不要求 Bridge 自己实现 GraphQL 引擎。普通业务不需要先引入 Protobuf 或 GraphQL。

这次目标是移除业务 Bridge 的 HTTP 协议和 TCP 监听端口；Gateway 公网 HTTP、Gateway→Fastify 代理和 CLI 控制通道属于现有独立契约，本提案没有将它们迁移为自定义 RPC。Named Pipe/UDS 仍会使用操作系统 I/O、缓冲和系统调用，不能承诺零开销或零复制。

## 需求依据

- 当前请求：Go 与 TS/ReScript 高效交换数据，JSON 默认，业务桥不走 HTTP，并能使用 Protobuf。
- 本轮澄清：GraphQL 由 npm 插件提供，尊重 Fastify 原生扩展方式；核心目标是语言之间的数据交换。
- 后续澄清：Protobuf 同样由应用选择的 npm 包和 Go 库提供，Bridge 只需透明传递它们的字节结果，不要求内置 Protobuf 编解码器、schema 注册/协商、类型生成器或 codec 插件系统。
- [初始协作讨论](codex://threads/01a26554-85ef-7da2-ac10-805bf4728d17)：用户要求明确的数据交换入口，后续收敛为 Fastify 原生 HTTP 扩展，不兼容其他 Web 框架。
- [上一轮实现](codex://threads/01a2685d-d919-7863-8da3-d91b7b5a9d25)：私有 HTTP Bridge 和插件路由发现已交付，并通过 PR #5 合并。
- 八张截图仅作为待评估的设计参考；其中的独立 Go Runtime、模块拆包、20 字节头和事件能力不视为已批准需求。

## 代码基线与实际发现

远端 main 在本次核查时为 `1ad5fa6546acd3f0c1d76a777634ac1852fd04e1`，包含实现提交 `23b737a`。原目录 `E:/BlockBridge/polyroute` 停在 `c93c5d9`，并有未提交的 `packages/go/templates/gateway/control.go` 修改；评估不改动该目录。

| 当前代码 | 已有能力与迁移影响 |
| --- | --- |
| `packages/go/templates/gateway/bridge.go` | 独立 loopback TCP + HTTP server、显式 method/path 分发、独立 token、artifact 校验、请求/响应上限、deadline、panic 隔离；替换监听及 wire 协议 |
| `packages/node/src/bridge/client.ts` | JSON 校验、fetch、AbortSignal、超时、错误分类、缓冲 Response；需要替换 fetch 和 Response 中心的内部实现 |
| `packages/node/src/bridge/runtime.ts` | 原生 Fastify decorator 和关闭钩子、同 Gateway artifact 的重连门槛；保留集成方式 |
| `packages/shared/src/bridge/index.ts` | HTTP origin、headers、startup connection 契约；改为带 transport 类型的 IPC endpoint 和握手契约 |
| `packages/cli/src/runtime/supervisor.ts` | Gateway 先提供私有服务，再初始化 Node 插件和激活公网；恢复时将新 Bridge 连接通知 Node |
| `packages/go/src/gateway/generate.ts` | Bridge 配置、源码及依赖参与 Gateway identity；在 owning module 中编译，保持只读模块策略 |
| `packages/rescript/bindings/PolyRouteGo.res` | 绑定同一个 Node 客户端；新 API 必须同步提供 JSON 和字节调用的绑定与真实编译验收 |

当前成功响应会在 Node 中缓冲、解析并验证 JSON，再构造 Response；调用方读取 `.json()` 时还会解析。这是可移除的重复工作，但未经 profiling，不能认定为主要瓶颈。当前 fetch 也可能复用连接，不能以“旧版每次都建立连接”为性能比较前提。

还有一个独立的正确性关注点：在 `JSON.parse` 之后验证数值，无法保证发现所有已发生的十进制精度损失。后续应明确 JSON 数字契约：有限 JS number；整数 ID、int64/uint64 和精确十进制使用字符串或带类型的 Protobuf，不能笼统宣称任意 JSON 数字无损。

## 方案比较

| 方案 | 优点 | 成本/适配程度 |
| --- | --- | --- |
| **本地 IPC + 小型帧 RPC（推荐）** | 无业务 HTTP 或 TCP 端口，JSON/bytes 共存，外部 Protobuf 字节可直接使用 | 必须实现并验证 framing、流控、请求状态机与跨平台传输 |
| HTTP over UDS/Named Pipe | 可复用大量 method/path、标准 handler 和状态语义 | 只移除 TCP 端口，仍使用 HTTP，不满足当前完整目标；保留为对照基线 |
| 进程内 Native/共享内存 | 特定工作负载可能减少复制或 IPC 成本 | 改变构建、崩溃隔离、内存所有权和更新模型；当前没有测量依据，不纳入首版 |

gRPC 的 Protobuf 消息和 HTTP/2 RPC 是不同层次。支持 Protobuf 不代表必须使用 gRPC；本次按用户要求不采用基于 HTTP/2 的业务桥。

## 建议的组件边界

```mermaid
flowchart LR
  TS[TypeScript] --> Client[共享 Node Bridge 客户端]
  RES[ReScript binding] --> Client
  GQL[Fastify GraphQL resolver] --> Client
  Proto[应用 npm 包编码的字节] --> Client
  Client <--> Codec[JSON / opaque bytes]
  Codec <--> Frame[帧解析与并发调用]
  Frame <--> IPC[UDS / Named Pipe]
  IPC <--> Gateway[现有 Go Gateway 内的 Bridge]
  Gateway --> Handler[显式注册的 Go 业务处理器]
  Handler --> GoProto[应用 Go 库解码及编码]
```

- 业务入口按 operation 显式注册，例如 `pricing.quote`；不开放任意 Go 函数发现或动态包加载。
- JSON 调用默认返回已解析的值；二进制调用使用 Uint8Array，不先转 Base64 或 JSON 字符串。Node Buffer 和子视图只传 byteOffset/byteLength 对应的范围。
- Protobuf 编解码和 schema 一致性完全由应用负责。Bridge 不读 `.proto`、不导入 Protobuf 运行时、不生成类型、不维护 codec 注册表；某种错误 schema 可能解码成功，不能承诺自动识别不匹配。
- 首版不需要 contentType 或 schemaId；操作自身确定业务字节的含义。若应用需要业务版本，可在操作名或业务 payload 内约定。
- Go 侧优先组合普通 `context.Context`、`json.RawMessage`/`[]byte` 和普通业务函数。生成器可直接生成薄适配器，避免为了一个函数引入新的业务框架。
- 现有 `request({method,path,json})` 和 `net/http` handlers 可以在迁移期间由内存适配器调用，IPC 上不发送 HTTP 报文。兼容期和移除时间在正式规格中明确，不能永久维护两套业务协议。
- 包名继续保留现有十个包，先在 shared/node/go/rescript/cli 内按职责组织目录；不采用截图中的新 npm 包拆分。

### 最小应用接口

```ts
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
interface CallOptions { signal?: AbortSignal; timeoutMs?: number }
interface GoDataBridge {
  callJson(operation: string, value: JsonValue, options?: CallOptions): Promise<JsonValue>
  callBytes(operation: string, value: Uint8Array, options?: CallOptions): Promise<Uint8Array>
}
```

示例的 Protobuf `encode`/`decode` 来自应用自己的库，不是 PolyRoute 提供的方法：

```ts
const encoded = QuoteRequest.encode({ quantity: 2 }).finish()
const returned = await app.polyrouteGo.callBytes('pricing.quote', encoded)
const quote = QuoteResponse.decode(returned)
```

两个接口共享连接、操作分发、超时、取消和错误契约。JSON 是便利适配；bytes 保留不透明 payload。ReScript 使用同一个 JS 客户端，字节绑定到原生 Uint8Array，可直接组合对应 npm binding。

`callBytes` 调用时同步复制输入视图，排队期间调用方改写原数组不影响请求；默认不接受 SharedArrayBuffer-backed 视图，避免无法稳定快照的并发写入。返回值有独立生命周期，不随内部缓冲池复用而变化。首版接受一次有上限的复制，测量证明必要之后再引入显式所有权转移 API。

Go 最小业务边界为 `func(context.Context, []byte) ([]byte, error)`，数据含义留给函数。JSON/bytes 操作模式由显式注册确定，调用模式不匹配在业务执行前拒绝。二进制业务返回的任意字节都可成功通过 Bridge；Go 侧 Protobuf 解码失败由业务适配器返回输入/业务错误，Node 对成功响应的解码失败归调用方，均不误判为损坏整个连接的 Bridge 协议错误。

## 截图中帧协议应补齐的部分

20 字节头的字节数是正确的，但仅有 codec 和 request ID 不足以完成调用。需要明确：协议版本/字节序、消息长度、metadata 与 payload 的边界、operation、请求预算及结果/错误语义。payload 模式只需 JSON/bytes，不为 Protobuf 单独分配 Bridge codec。

建议 PoC 使用“固定头 + 有上限的 metadata + payload”。metadata 承载短操作标识、超时预算和结果信息；payload 保留原生 JSON 或二进制字节。可评估在截图头之后加入 metadata 长度字段，而非未经验证就冻结 20 或 24 字节的 wire ABI。所有长度必须先校验、后分配，且总长度有上限；未知 flags、版本和 codec 明确拒绝。

HELLO 使用固定可识别的握手编码，校验随机凭证、协议、Gateway artifact、连接 session、JSON/bytes 能力和限制。它不协商 Protobuf schema，也不保证业务字节可被正确解码；这由应用测试保障。调用模式不兼容明确拒绝，不静默转换 payload。

首个闭环需要 HELLO/ACK、REQUEST、RESPONSE、ERROR、CANCEL。心跳或优雅关闭可按真实生命周期需要加入。Go 主动事件、反向 RPC、GraphQL subscriptions 和可靠事件重放分开设计，不因帧头预留空间就声称已经支持。

### 并发、取消和故障

- 每个 Node Runtime 持有长期连接，Gateway 可以同时接收旧/候选 Node Runtime 的独立连接。响应按 ID 关联，可以乱序完成。
- 64 位 ID 在 JS 内使用 BigInt 或固定字节键；按 session 作用域唯一，不能通过 Number 损失精度，不能在仍可能收到迟到响应时复用。
- 正确处理一次 read 只有部分头、部分 payload 或多个完整帧；Go 的并发 handler 通过统一 writer/有界队列写帧，禁止交错字节。
- 每连接/进程限制最大帧、在途请求数、排队字节、handler 并发和握手时间。Node 遵守 write/drain；服务端读取、执行和写出均有预算，不能无限创建 goroutine 或任务。
- CANCEL 取消 Go context，但不能回滚已完成的副作用，也不能强行终止不响应 context 的业务函数。取消和完成竞态只允许一次终结，迟到结果清理状态。
- 断线终结所有在途调用，返回明确错误。自动重连仅恢复后续调用；不自动重放可能已经执行的写操作，不承诺 exactly-once。
- 业务错误与协议/超时/不可用分开。一次业务失败不关闭整条连接；协议损坏或身份不匹配关闭连接，不回退到 HTTP。
- 单条字节流仍有大消息阻塞小消息的风险。先限制 unary 帧大小并测量混合负载，只有证据表明有需要再加有限连接池或流分块协议。

## Windows 和模块依赖：先过可行性门槛

Node 的 `net` 支持 Unix socket 和 Windows named pipe；这不代表 Go `net.Listen("unix", ...)` 等同于 Windows named pipe。

Windows 优先评估成熟的 `microsoft/go-winio`：其基于 IOCP 的管道实现比临时手写 Win32 并发 I/O 更适合作为性能候选。但它是应用 Go 构建的依赖，不能静默添加到用户 go.mod/go.work，也不能破坏 vendor/readonly/internal 语义。

建议先验证以下可交付路径：现有应用自行显式声明所需版本，生成器仅做只读预检并提供准确诊断；新项目 init 可在新建的模板中声明固定依赖版本。这与“修改已有用户模块”不同。若要求已有应用完全不新增 Go 依赖，则另行评估随框架携带完整、许可兼容的实现及其传递依赖；尚未证明该方案可用，不能直接承诺。

Windows PoC 必须验证明确 ACL、本机限制、不可预测的实例名、占名竞争和握手 token。Unix 侧使用私有短路径目录、权限限制和受控的崩溃残留清理；socket 不放在可能超过系统长度限制的完整 generation 路径下。endpoint/session 随实际 Gateway 实例创建，凭证不写入不可变产物。

stdio 并非禁止的技术，但当前 Node 和 Go 都由 CLI 管理，并有候选进程、重启和重新连接。让 CLI 中转业务字节会增加复制及生命周期耦合，也会与现有 stdout 启动消息/日志区分问题叠加，故不作为默认传输。

## 生命周期必须保留的保证

| 情景 | 要求 |
| --- | --- |
| 冷启动/插件初始化 | Go Bridge 先 ready，客户端握手成功后再运行依赖 Go 的插件；候选验收成功才发布公网 |
| Node-only 更新 | 复用 Gateway 和其 Bridge endpoint；新旧 Node 独立 session，不要求相同 generationId，不重建 Go |
| Go 更新 | 新 Gateway/new endpoint 及契约验收；保留旧 executable、Node child 与不可变 generation，失败恢复原服务 |
| 同 artifact 崩溃恢复 | 新实例有新 session/凭证；先握手再确认重连；旧在途请求失败，不跨 session 接受旧响应 |
| rollback | 恢复对应 Gateway artifact、业务契约、Node 客户端和正确的运行时 endpoint，不复用已死亡进程的 pipe/socket |

只有 Gateway artifact 相同还不足以替代 connection session；反之，Node-only 更新不应因 generationId 改变被拒绝。新旧 Node 客户端的 Bridge 协议与 JSON/bytes 模式兼容性必须在发布前检查；Protobuf schema 和业务版本兼容性由应用自身的集成测试负责，不属于 Bridge 握手保证。

## GraphQL 接入

Fastify 的 Mercurius 插件提供 GraphQL schema、resolver、loader、hooks 等能力。推荐保持 `app.register(mercurius, ...)`，resolver 通过同一 Bridge 调用 Go。GraphQL query/mutation 的校验和执行属于插件，不属于传输层。

以真实 Fastify → GraphQL resolver → Go → GraphQL 结果作为验收，并用 loader/批量业务 operation 避免每个字段单独跨进程造成 N+1。不能因为插件自身支持 subscription，就推断 PolyRoute 已验证 WebSocket 或流订阅；它们需要单独的端到端验证。

## 下一阶段顺序与准入标准

1. **传输与性能 PoC**：同一业务分别测当前 HTTP、JSON over IPC、外部 Protobuf 字节 over IPC；Windows 优先验证 named pipe、模块依赖、取消、关闭及多个 Node 客户端先后/同时连接。此阶段不改变生产 Node-only 更新流程，完整 supervisor 重连留给运行时迁移。PoC 通过后再冻结 wire 规格和依赖方案；执行步骤见[第一阶段计划](../plans/2026-12-12-go-bridge-ipc-poc.md)。
2. **协议与共享客户端**：先写失败测试，覆盖 TS/Go 字节级互操作、半包/粘包、乱序并发、坏帧、队列上限、取消/完成竞态、连接丢失和无自动重放。
3. **运行时迁移**：接入现有 Gateway 生成器、CLI、Fastify decorator 和 ReScript binding；验证启动依赖、Node-only 更新、Go 更新、失败恢复及 rollback。
4. **生态验收**：应用使用真实外部 Protobuf 库完成编码→Bridge→Go 解码/业务/编码→Bridge→Node 解码；覆盖 int64/bytes/嵌套，验证畸形字节由应用 decoder 处理，Bridge 不识别 schema；真实 Mercurius query/mutation 调 Go，保留原生 Fastify 行为。
5. **独立安装与三平台回归**：十包打包/仓库外安装、内置模板、vendor/readonly/Go internal、Windows/Linux/macOS。交付记录明确实际运行平台。

性能报告至少包括相同 payload（256 B/4 KiB/64 KiB/512 KiB）、相同业务与并发（1/16/64/256），预热、持续时长、运行次数、Node/Go/OS/CPU 版本、连接池策略、吞吐、P50/P95/P99、错误率、CPU、RSS/分配和慢消费者时的队列峰值。另测大小消息混合与取消风暴。JSON 和 Protobuf 使用等价业务数据，但分别记录编码大小、编解码成本和总时延；不得用空回声吞吐替代真实业务结果。

不预设 IPC 必然快若干倍；不在测量前选择 shared memory、复杂流协议或原生模块。正确性、内存有界和更新失败保留旧服务是性能验收前置条件。

## 官方资料

- [Node 24 net：IPC support](https://nodejs.org/docs/latest-v24.x/api/net.html#ipc-support)：Windows named pipe 与 Unix socket；Unix 路径长度及清理行为。
- [Node stream：write/drain](https://nodejs.org/api/stream.html#event-drain)：遵守背压，避免无限缓冲。
- [Microsoft go-winio](https://github.com/microsoft/go-winio)：Windows named pipe、net transport 和 IOCP。
- [CreateNamedPipe](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipea) 与 [Named Pipe Security](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)：本机限制与显式访问权限。
- [Protobuf techniques](https://protobuf.dev/programming-guides/techniques/)：消息不自带外层流边界，也不自带完整类型描述，需要 framing 和 schema。
- [GraphQL specification](https://spec.graphql.org/September2025/#sec-Serialization-Format)：GraphQL 不固定传输和序列化格式。
- [Mercurius](https://github.com/mercurius-js/mercurius)：原生 Fastify GraphQL 插件和 resolver/loaders。

## 本轮验证记录

本轮仅研究与编写提案，未更改运行时代码，也未提交或合并此提案。

- 在包含 PR #5 实现的工作树中执行 `pnpm exec vitest run --config vitest.config.ts packages/shared/test/bridge/index.test.ts packages/shared/test/bridge/startup.test.ts packages/node/test/bridge/client.test.ts packages/go/test/gateway/bridge.test.ts packages/go/test/gateway/bridge.integration.test.ts`：5 个文件、37 个用例通过。
- 新提案工作树执行 `node scripts/structure/check.mjs`：133 个代码文件的目录和命名检查通过。
- 新文档执行 `git diff --no-index --check -- NUL docs/superpowers/specs/2026-12-12-go-bridge-ipc-evaluation.md`：未报告空白错误；Git 提示工作树换行将按现有设置转换为 CRLF。
- 通过 Node 实际解析 `{"n":9007199254740991.1}`，得到 `9007199254740991`，而 `Number.isSafeInteger` 返回 true，确认仅在解析后验证无法发现该精度损失。

这些结果只证明当前 HTTP Bridge 的所选回归和文档检查，不代表新 IPC 实现、三平台运行或性能已经通过。

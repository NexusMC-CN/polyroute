# Go Bridge 本地 IPC 第一阶段实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框跟踪进度。实现前加载 TDD，交付前加载 verification-before-completion；每个任务先通过规格审查，再通过代码质量审查。

**目标：** 在不替换现有运行时的独立验收 fixture 中，证明 JSON 与外部 Protobuf 字节可以通过本地 IPC 与 Go 并发交互，并测得与现有 HTTP Bridge 可比较的性能结果。

**架构：** Linux/macOS 使用 UDS、Windows 使用 Named Pipe；Node→Go unary RPC 使用 JSON/bytes 两种模式、显式操作、一次握手和持久连接。原型只放在独立 fixture 中，Go 业务处理器与 Bridge 编译进同一个原型可执行程序，生产 Gateway、CLI 和 Fastify 暂不迁移；PoC 结果决定后续生产规格。

**技术栈：** 仓库本地 Node/TypeScript/ReScript、Go、Vitest；Windows 候选 go-winio；验收应用使用 protobufjs 和 Go protobuf 库。外部编解码依赖只属于 fixture，Bridge 核心不依赖它们。保留现有十个 workspace 包。

**状态：** 独立原型、Windows 正确性与四类测量已交付；生产未迁移。结果、源版本和最终 55 文件/547 用例证据见[阶段 A 结果](../specs/2026-12-12-go-bridge-ipc-poc-results.md)。最后补充工具的独立复审尚未完成，不能将下方全部审查门槛视为已关闭。阶段 B [规格](../specs/2026-12-12-go-bridge-ipc-production.md)和[计划](2026-12-12-go-bridge-ipc-production.md)已编写但未执行。

## 总体开发顺序

| 阶段 | 交付物 | 进入下一阶段的条件 |
| --- | --- | --- |
| A：本计划 | 独立 IPC 原型、真实二进制互操作和性能报告 | 字节正确、容量有界、取消/关闭可用；Windows 依赖方案明确；报告列明实际执行平台 |
| B：生产协议与客户端 | shared 中的帧/连接契约，node 中的 JSON/bytes 客户端，Go 端处理器分发 | 生产规格根据 A 的结果确定；跨语言固定字节向量、半包和状态机回归通过 |
| C：运行时迁移 | Gateway 编译注册、CLI bootstrap/recovery、Fastify decorator、ReScript binding | Node-only 不重建 Go，Go 更新和失败恢复/rollback 通过真实进程验收 |
| D：生态和分发 | 外部 Protobuf、Mercurius、十包仓库外安装、平台报告 | 应用层互操作与打包安装验证完成，明确未验证的协议/插件能力 |

B/C/D 各自编写对应生产规格和可执行计划。本计划不将 PoC 的接口、wire 布局或测试依赖自动升级为稳定公共契约，也不预先创建另一套框架包。

## 工作区和基线

- 工作区：`E:/CodexTrees/polyroute-bridge-ipc-design-20261212/polyroute`；分支 `codex/bridge-ipc-design-20261212`，基于包含 PR #5 的 `1ad5fa6`。
- 原目录中未提交的 `control.go` 不属于本任务，不复制或修改。
- 实现开始先检查当前 HEAD、AGENTS.md、依赖锁文件及 `git status`，避免把本计划的历史基线当作现状。
- 依赖安装使用 `pnpm install --frozen-lockfile`。先运行当前 Bridge 的五个定向测试，再实现 PoC；若基线失败，先识别失败原因并报告，不能声称由新原型造成。
- 新的 fixture 不是 workspace 包；不要添加第十一个 `@nexusmc/polyroute-*` 包。fixture 在测试临时目录执行 `npm ci` 和 `go build -mod=readonly`，避免依赖包提升。

## 原型边界和文件职责

| 文件 | 职责 |
| --- | --- |
| `fixtures/bridge-ipc/package.json`、`package-lock.json` | 原型应用的本地工具及外部 protobufjs/ReScript 依赖 |
| `fixtures/bridge-ipc/go.mod`、`go.sum` | 原型专用模块，显式锁定管道及业务 Protobuf 依赖 |
| `fixtures/bridge-ipc/src/bridge/frame.ts` | TS 帧编码/增量解码和长度限制 |
| `fixtures/bridge-ipc/src/bridge/connection.ts` | 本地 IPC 连接、HELLO/ACK、超时和关闭 |
| `fixtures/bridge-ipc/src/bridge/client.ts` | JSON/bytes 调用、在途表、取消、写队列和关闭 |
| `fixtures/bridge-ipc/src/gateway/frame.go`、`frame_test.go` | Go 帧编码/解码、固定向量与边界测试 |
| `fixtures/bridge-ipc/src/gateway/transport_windows.go`、`transport_unix.go` | 平台监听、权限、随机 endpoint 和清理 |
| `fixtures/bridge-ipc/src/gateway/main.go`、`server.go` | 单可执行程序的握手、操作分发、取消、读写状态机 |
| `fixtures/bridge-ipc/src/service/handlers.go` | 示例 JSON/bytes/Protobuf 业务，保持与传输代码分离 |
| `fixtures/bridge-ipc/src/schema/quote.proto`、`quote.pb.go` | 示例应用 schema 及生成代码；记录生成工具版本 |
| `fixtures/bridge-ipc/src/Bindings.res`、`Smoke.res`、`rescript.json` | 同一 JS 客户端的 JSON/Uint8Array 绑定及真实编译调用 |
| `packages/go/test/poc/bridge/frame.test.ts`、`transport.test.ts`、`client.test.ts`、`interop.test.ts` | 从仓库测试入口驱动临时应用、构建和真实跨进程交互 |
| `packages/go/test/poc/bridge/support.ts` | 临时项目准备、构建、进程探针、退出与清理的共享支持 |
| `scripts/bridge/benchmark.mjs` | 分离传输与业务编解码测量，保存 JSON 和 Markdown 报告 |
| `scripts/bridge/quote.mjs`、`load.mjs`、`faults.mjs`、`environment.mjs` | 等价报价/codec、混合及故障测量，记录实际环境与原始 JSON |
| `fixtures/bridge-ipc/src/gateway/capacity_test.go`、`packages/go/test/poc/bridge/protocol.test.ts`、`load.test.ts` | 可控取消持槽、坏 ERROR 类型、实际负载工具及 native Node 入口回归 |
| `packages/go/test/poc/bridge/benchmark.test.ts` | 统计口径、预热排除、错误计数和运行清理 |
| `docs/superpowers/specs/2026-12-12-go-bridge-ipc-poc-results.md` | 实际结果、版本、限制及生产方案决策 |

只有完成对应任务时才创建其文件；不提交空目录、占位实现或伪造结果文件。

## 原型协议和 API

### 数据接口

```ts
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface BridgeClient {
  callJson(operation: string, value: JsonValue, options?: CallOptions): Promise<JsonValue>
  callBytes(operation: string, value: Uint8Array, options?: CallOptions): Promise<Uint8Array>
  close(): Promise<void>
}
export interface BridgeConnection { path: string; token: string; gatewayArtifactId: string }
export function connectBridge(connection: BridgeConnection): Promise<BridgeClient>
```

operation 为 1–128 个 ASCII 字符，格式 `[a-z][a-z0-9]*(?:[._][a-z0-9]+)*`。注册项声明 JSON 或 bytes 模式；不存在的操作/错误模式在业务执行前拒绝。Go 使用标准 `func(context.Context, []byte) ([]byte, error)` 边界；JSON 的编解码由 JSON 操作适配器提供。

两种调用都要求输入大小有界；JSON 拒绝循环引用、非有限数值、非安全整数、undefined、BigInt 及无法稳定序列化的对象。小数使用 JS number 语义，不承诺任意十进制精确。`callBytes` 同步复制调用时的视图范围；拒绝 SharedArrayBuffer，返回数据不可随解码器缓存复用变化。超过限制在复制/序列化后入队前拒绝；字节长度可预先判断，JSON 遍历也要限制深度与处理量。

### PoC wire 布局

使用 24 字节头，数值为 big-endian，仅用于原型：magic 2（ASCII PR）、version 1（值 2，与旧 HTTP 协议区分）、kind 1、mode 1（0=JSON，1=bytes）、reserved 3（全零）、requestId 8（uint64）、metadataLength 4、payloadLength 4；之后是 metadata UTF-8 JSON 和 payload。HELLO/ACK 固定使用 JSON，不由 payload mode 决定握手的解析方式。

kind：1 HELLO、2 ACK、3 REQUEST、4 RESPONSE、5 ERROR、6 CANCEL。握手 ID 为 0，调用 ID 从 1 单调递增，连接内不复用；JS 使用 BigInt/固定字节键。reserved、version、kind、mode 不合法关闭连接，不猜测下一个 magic 重新同步。

默认 metadata ≤ 4 KiB、payload ≤ 1 MiB、每连接在途 ≤ 64、每连接写队列 ≤ 8 MiB、进程连接数 ≤ 8（包含未握手连接）、进程总在途 ≤ 128、进程业务执行并发 ≤ 64、握手/写停滞超时 2 s、默认调用超时 5 s、最大调用超时 30 s。队列容量检查在快照/入队前预留预算，完成或失败释放。所有上限写成两端一致的原型常量，允许 benchmark 的受控配置降低上限来验证背压，不允许业务调用绕过上限。

HELLO metadata：`{token,gatewayArtifactId,clientNonce}`；ACK metadata：`{gatewayArtifactId,clientNonce,sessionId}`。随机 sessionId 每次握手产生，连接对象绑定该会话；只在握手成功后交给调用者。生成器并不从这些字段推断业务 schema。

REQUEST metadata：`{operation,timeoutMs}`；RESPONSE metadata 为 `{}`；ERROR metadata：`{kind,code,message}`，kind 只允许 `input/business/timeout/cancelled/overload`。传输损坏、身份或版本错误关闭连接，客户端映射 protocol/unavailable；业务 ERROR 不关闭连接。ERROR payload 为空且消息长度有界，不传凭证和堆栈。CANCEL 引用原 requestId，无 metadata/payload，协作式取消 context。

客户端超时覆盖排队和网络等待；发出请求时仅携带剩余预算，Go 用本机单调计时创建 context。handler 无法强制中断：忽略 context 时仍占用执行槽，保持全局并发上限，不能在调用方超时后无限启动新工作。

该 wire 只用于测量，不支持事件、反向调用、分块、订阅或自动重放；不在原型阶段添加 contentType、schemaId、Protobuf codec 或插件注册系统。

## 任务 1：可互操作的有界帧编解码

**文件：** frame.ts、frame.go/frame_test.go、frame.test.ts、fixture manifest 和 support.ts。

- [x] 写固定向量、每个字节切分、多个帧合并、长度溢出、未知字段值和截断 EOF 的失败测试。

```ts
const frame = { kind: 3, mode: 1, requestId: 1n, metadata: { operation: 'echo.bytes', timeoutMs: 5000 }, payload: Uint8Array.of(0, 255, 1) }
// encodeFrame/frameDecoder 属于本任务创建的 frame.ts。
const encoded = encodeFrame(frame)
for (let split = 0; split <= encoded.length; split++) {
  const decoder = frameDecoder()
  const actual = [...decoder.push(encoded.subarray(0, split)), ...decoder.push(encoded.subarray(split))]
  expect(actual).toEqual([frame])
}
```

- [x] 运行 `pnpm exec vitest run --config vitest.config.ts packages/go/test/poc/bridge/frame.test.ts`，确认失败来自缺少编码器/行为，而非安装错误。
- [x] 实现最小 TS/Go parser；对声明长度先做上限和总长度检查，保留分片队列/游标，避免每个 chunk 反复拼接整个缓冲。测试固定 frame 的十六进制在两端相同；任意 bytes 不作 UTF-8 解码。
- [x] 相同测试转绿；Go 端执行 `go test ./src/gateway`（工作目录为 fixture 的临时副本）。畸形长度不能触发按攻击者声明的巨大分配。
- [x] 通过规格/代码质量审查，提交该任务，记录实际命令与结果。

## 任务 2：真实本地传输和模块边界

**文件：** transport_windows.go、transport_unix.go、main.go、connection.ts、transport.test.ts、fixture go.mod/go.sum。

- [x] 写真实进程测试，等待受控 stdout 启动对象 `{path,gatewayArtifactId}`；无配置的旧业务桥不受影响。验证 endpoint 类型、未握手超时、错误 token、错误 artifact、客户端关闭、重复运行和进程退出清理。

```ts
// startFixture 在 support.ts 创建临时应用并启动原型 executable。
const server = await startFixture()
// openConnection 属于本任务的 connection.ts，只握手和关闭；任务 3 的
// connectBridge 在它之上增加请求能力，任务 2 不依赖尚未实现的调用客户端。
await expect(openConnection({ ...server.connection, token: 'wrong' })).rejects.toMatchObject({ kind: 'protocol' })
const connection = await openConnection(server.connection)
await connection.close()
await server.stop()
```

- [x] 运行 `pnpm exec vitest run --config vitest.config.ts packages/go/test/poc/bridge/transport.test.ts`，确认尚无 IPC listener 的预期失败。
- [x] Unix 使用 Go net 的 UDS，在私有短目录内监听并设置权限；Windows 使用 go-winio 的 byte-mode pipe，配置当前用户允许的 security descriptor、本机拒绝远端和随机名称，验证占名失败而非连接错误服务。选库源码/选项要核对，不能假定默认安全参数满足要求。
- [x] 原型模块显式声明 go-winio `v0.6.4`、Go protobuf `v1.36.12`；应用 fixture 显式声明 protobufjs `8.8.1`。这些是本轮注册表核对到的候选版本，实施时记录许可证、传递依赖、工具链约束和实际安装结果；不用浮动 latest。
- [x] 在 fixture 临时副本中记录 go.mod/go.work/go.sum 的 hash，执行只读构建并复核内容未变化；独立子用例由 fixture 自身先准备 vendor，再执行 vendor 模式构建。生产现有应用不被自动添加依赖；后续 init 可为新应用模板显式生成依赖。
- [x] 用 Node net 连接真实 Go listener，确认握手成功后可双向收发并正确释放资源。记录每个实际执行平台；交叉编译不算运行验收。
- [x] 通过两阶段审查并提交。若 Windows 候选库无法满足权限、取消/关闭或只读模块构建，先记录证据并调整本阶段方案，不静默回退 HTTP/TCP。

## 任务 3：共享 JSON/bytes 客户端与有界并发

**文件：** client.ts、server.go、handlers.go、client.test.ts、support.ts。

- [x] 写失败测试：64 个不同延迟请求乱序完成、模式不匹配、未知操作、超限、慢消费者、两客户端隔离、handler panic、断线、取消/完成竞态、输入快照和返回值生命周期。

```ts
const source = Uint8Array.of(9, 0, 255, 8)
const pending = client.callBytes('echo.bytes', source.subarray(1, 3))
source.fill(7)
expect(await pending).toEqual(Uint8Array.of(0, 255))
await expect(client.callJson('echo.bytes', {})).rejects.toMatchObject({ kind: 'input' })
```

- [x] 运行 `pnpm exec vitest run --config vitest.config.ts packages/go/test/poc/bridge/client.test.ts`，记录失败。
- [x] 实现在途请求 Map、单一有界 writer、drain 等待、剩余超时预算、连接关闭统一终结和 Go 执行槽。读循环持续处理 CANCEL/响应，不为每个读到的请求无限创建 goroutine；过载返回稳定错误。
- [x] 增加并运行故障测试：写停滞关闭连接、handler 忽略取消仍占执行槽、重复完成只终结一次、上一连接结果无法进入新连接在途表。断线后的在途调用失败，原型不自动重连或重放；生产重连交给既有 supervisor 迁移阶段。
- [x] 真实 JSON 对象嵌套/中文/null 往返；非有限值、BigInt、循环对象和超限输入在业务执行前拒绝。bytes 的空值、随机值、0x00、Buffer 子视图和最大合法帧逐字节往返。
- [ ] 检查慢消费者/取消风暴下队列与执行计数从未超过常量限制；通过两阶段审查并提交。

## 任务 4：外部 Protobuf 与 ReScript 真实互操作

**文件：** quote.proto、quote.pb.go、handlers.go、Bindings.res、Smoke.res、rescript.json、interop.test.ts、fixture manifests。

- [x] 在 fixture 应用定义以下业务 schema，生成 Go 类型并记录 protoc/protoc-gen-go 的精确版本；生产框架不提供生成器。

```proto
syntax = "proto3";
package bridgepoc;
option go_package = "example.com/bridgepoc/src/schema";
message QuoteRequest { int64 account_id = 1; int32 quantity = 2; bytes attachment = 3; }
message QuoteResponse { int64 account_id = 1; int64 total_minor = 2; bytes attachment = 3; }
```

- [x] 写失败测试：protobufjs 在应用侧加载 schema，构造 account_id 为字符串的消息并编码；调用 `callBytes('pricing.quote', bytes)`；Go 业务用 proto.Unmarshal/Marshal 返回 quantity×125 的金额；Node 解码后以字符串比较 account_id 和 total_minor。涵盖超过 JS 安全整数的 int64 和含零字节附件，不先转换为 JS number。

```ts
const request = Request.fromObject({ accountId: '9223372036854775807', quantity: 2, attachment: Uint8Array.of(0, 255) })
const bytes = await client.callBytes('pricing.quote', Request.encode(request).finish())
const result = Response.toObject(Response.decode(bytes), { longs: String, bytes: Array })
expect(result).toMatchObject({ accountId: '9223372036854775807', totalMinor: '250', attachment: [0, 255] })
```

- [x] 运行 `pnpm exec vitest run --config vitest.config.ts packages/go/test/poc/bridge/interop.test.ts`，确认新业务/绑定尚缺的预期失败。
- [x] 实现业务适配器：畸形 Protobuf 请求返回 application input 错误，Bridge 不查看 schema；合法 frame 内返回的不可解码字节只让调用方 decoder 报错，之后同一连接仍能成功调用 JSON/bytes。
- [x] ReScript binding 直接绑定同一个 JS `callJson` 和 `callBytes`，bytes 使用原生 Uint8Array。真实本地 ReScript 编译后运行 Smoke：JSON、字节、取消均使用同一 Node 客户端，不另建一条 ReScript 通信协议。
- [ ] 搜索 fixture 传输目录，确认不导入 protobufjs、不读 `.proto`；Protobuf 只出现在 schema、业务和互操作测试中。通过两阶段审查并提交。

## 任务 5：可比较的性能证据与后续决策

**文件：** benchmark.mjs、benchmark.test.ts、PoC results 文档；按需要复用已有 HTTP Bridge 构建支持，不改生产业务语义。

- [x] 为 benchmark 的统计/输入选择写小型工具级测试，确认 warmup 不计入样本、payload 实际字节大小准确、错误单独计数、所有连接和进程在运行结束时关闭。
- [x] 先执行 smoke：256 B、并发 1、预热 1 s、测量 3 s，确认报告 JSON 字段完整，无未结束调用。
- [x] 正式比较两组：相同 JSON 业务走现有 HTTP/新 IPC；相同二进制 payload 走新 IPC（隔离传输成本）。另列应用 JSON/Protobuf 编解码及相同计算业务的端到端数据，不能把“二进制比 JSON 小”误报为传输收益。
- [x] 使用 256 B/4 KiB/64 KiB/512 KiB、并发 1/16/64/256，预热 3 s、每轮测量 10 s、至少 3 轮，随机化实现的运行顺序。并发 256 包含有界等待/过载指标，不将拒绝的调用计为成功吞吐。
- [x] 记录吞吐、P50/P95/P99、错误率、CPU 时间、Node/Go 内存及队列/执行峰值；另测大小消息混合、取消风暴和慢消费者。记录 Node/Go/OS/CPU、依赖版本、HTTP 连接策略、硬件负载和所有命令。
- [x] 一次工具等待不超过 60 s；较长矩阵通过可轮询进程执行，并在有意义的阶段报告进度。首次 smoke 未通过不运行完整矩阵。
- [x] 编写真实 results 文档，清楚区分实际运行与未运行平台。根据证据决定是否保留单连接、是否需要大消息单独通道、依赖方案是否满足现有构建约束。没有证据时不添加 shared memory/连接池/零复制 API。
- [x] 在文档中给出阶段 B 的具体设计输入，再编写 B 的生产协议规格和实现计划；不能直接把 fixture 复制成生产实现而省略生命周期审查。

## 全阶段完成检查

- [ ] 上述每项任务的失败→通过证据、规格审查和代码质量审查均已记录。
- [x] `pnpm check:structure`、新原型定向套件、`pnpm typecheck` 与 `git diff --check` 通过。
- [x] 现有 Bridge 五个定向文件及 CLI bridge 更新/rollback 回归通过，确认 PoC 没有改变生产通道。
- [ ] 若修改包清单、构建或分发脚本，再运行 `pnpm build`、`pnpm verify:packages`、`pnpm verify:install`；只增加独立 fixture 时不把未执行的检查写成通过。
- [x] 十个 workspace 包名未变；框架核心没有 Protobuf/npm GraphQL 运行时依赖；原应用 go.mod/go.work 和未提交的 control.go 未被修改。
- [x] 交付说明明确：PoC 实际平台、依赖、性能数据、已知限制、尚未迁移生产运行时。没有 Windows/Linux/macOS 全部运行证据时不宣称三平台通过。


## 审查及未执行项说明

任务 1/2 的独立规格/质量审查通过。冻结版 Node、Go、benchmark 又经三份独立只读审查；反馈已补回归和测量。最终 b606c72 的字节硬化及补充工具由主代理复核，独立复审未能启动，所以上述对应复审复选框保持未关闭。

十包 verify:packages / verify:install 本轮未执行；生产包清单和分发没有变化，独立 fixture 安装验收不冒充该结果。Linux/macOS 运行、race detector 和生产运行时迁移也未执行。性能和最终命令细节以阶段 A 结果文件为准。

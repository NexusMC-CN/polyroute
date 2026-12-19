# Go Bridge 使用与迁移

适用版本：`0.3.0`。Bridge 的 v2/v3 是 IPC 协议版本，与框架发行版本分开。[文档目录](index.md) · [升级指南](upgrade.md)。

Bridge 将私有业务 operation 编译进 Go 应用 Gateway，通过 Windows Named Pipe 或 Unix UDS 连接 Node。v2 保留 Node→Go unary JSON/bytes；受管理运行时协商 v3 后支持 Go→Node 回调和双向 bytes stream。常驻公开入口不加载业务 Go 代码；Bridge 直接连接对应应用进程。公开 HTTP/WebSocket/SSE 使用各运行时原生接口。公开入口保持 HTTP/1.1，HTTPS 证书终止和 HTTP/2、HTTP/3 由前置代理处理。

## 配置与 Go 业务函数

应用 go.mod 的 module 假设为 example.com/shop，配置如下：

~~~ts
export default {
  gateway: {
    bridge: {
      operations: [
        { operation: 'pricing.quote', mode: 'json', package: 'example.com/shop/internal/pricing', function: 'Quote' },
        { operation: 'pricing.echo', mode: 'bytes', package: 'example.com/shop/internal/pricing', function: 'Echo' },
      ],
    },
  },
}
~~~

internal/pricing/bridge.go：

~~~go
package pricing

import (
    "context"
    "encoding/json"
    "errors"
)

func Quote(ctx context.Context, payload []byte) ([]byte, error) {
    var input struct {
        SKU string `json:"sku"`
        Quantity int `json:"quantity"`
    }
    if err := json.Unmarshal(payload, &input); err != nil { return nil, err }
    if input.SKU == "" || input.Quantity < 1 { return nil, errors.New("invalid quote") }
    if err := ctx.Err(); err != nil { return nil, err }
    return json.Marshal(map[string]any{
        "sku": input.SKU, "quantity": input.Quantity,
        "amount": "9223372036854775807",
    })
}

func Echo(ctx context.Context, payload []byte) ([]byte, error) {
    if err := ctx.Err(); err != nil { return nil, err }
    return append([]byte(nil), payload...), nil
}
~~~

operation 使用小写字母、数字及点/下划线分段，最多 128 字符，例如 pricing.quote；重复、非法模式、未知字段和函数签名错误阻止构建。Go 包必须属于所选模块可见的构建闭包，遵守 internal、build tags、embed、workspace/vendor 约束。相同原始包的公开路由与私有 operation 共享包实例。

operations 与 register 均为空时不创建 Bridge listener。Windows 启用 Bridge 时，当前固定要求 Go 1.26.0+、go-winio v0.6.4 和 x/sys v0.49.0；缺少依赖时先按[依赖指南](dependencies.md)显式安装。构建不会修改用户的 go.mod、go.sum、go.work 或 go.work.sum。

## TypeScript 与 Fastify

~~~ts
import type { Handler } from '@nexusmc-cn/polyroute'

export const POST: Handler = async (request) => {
  const bridge = request.server.polyrouteGo
  if (!bridge) throw new Error('Go Bridge is not configured')
  return bridge.callJson('pricing.quote', { sku: 'A1', quantity: 2 }, {
    timeoutMs: 1_000,
  })
}
~~~

Node 在 IPC 身份握手成功后安装稳定的 app.polyrouteGo facade，再初始化用户插件和执行 onReady，最后报告 ready。插件初始化中可直接 await app.polyrouteGo.callJson(...)。未配置 Bridge 时该 decorator 为 undefined。嵌入模式由宿主提供连接和管理其 Fastify 实例。

~~~ts
const controller = new AbortController()
const returned = await bridge.callBytes('pricing.echo', new Uint8Array([1, 2, 3]), {
  timeoutMs: 1_000, signal: controller.signal,
})
~~~

返回值直接是普通 JSON 或 Uint8Array，没有 HTTP Response、status 或 headers。需要 Protobuf 时，将 npm 编码器的 Uint8Array 传给 bytes operation，Go 函数用应用自己的 Protobuf 库解码与编码；Bridge 不识别 schema。直接使用公开构造器时必须 await createGoBridgeClient(connection)，并在结束时 await client.close()。普通应用使用运行时提供的 facade。

## ReScript

把发行包 bindings/PolyRoute.res 和 bindings/PolyRouteGo.res 纳入应用 sources。request->PolyRouteGo.server->PolyRouteGo.client 返回 option<PolyRouteGo.t>。对已取得的客户端：

~~~rescript
@val @scope("JSON") external parseJson: string => JSON.t = "parse"

let quote = (bridge: PolyRouteGo.t) => {
  let payload = parseJson(`{"sku":"A1","quantity":2}`)
  PolyRouteGo.callJsonWithOptions(bridge, "pricing.quote", payload, {timeoutMs: 1000})
}

let echo = (bridge: PolyRouteGo.t) => {
  let payload = PolyRouteGo.bytes([1, 2, 3])
  PolyRouteGo.callBytes(bridge, "pricing.echo", payload)
}
~~~

bytes 是 Uint8Array 的 opaque binding；提供 byteLength、byteAt、abortController、signal 和 abort。WithOptions 方法接受 timeoutMs 和 signal，与 TS 使用同一客户端。真实 ReScript 编译、取消及 npm/Go Protobuf 互操作的历史结果见[验证范围](#验证范围)。

## v3 回调与 bytes stream

| 入口 | Node→Go unary | Node→Go stream | Go→Node 回调 |
| --- | --- | --- | --- |
| standalone createGoBridgeClient | v2 JSON/bytes | 不提供 | 不提供 |
| 受管理 app.polyrouteGo，v3 对端 | JSON/bytes | 原生 Duplex | JSON/bytes/Duplex |
| 受管理 facade，旧 v2 Gateway | JSON/bytes | 拒绝 | 注册回调后拒绝 ready |

原有 operations 配置和 Go unary 签名无需改写。新 Gateway 同时服务 v2 与 v3 会话；配置 register 时要求完整 v3 能力，不满足时阻止候选 ready。启动连接描述中的 protocolVersion: 2 仍是兼容的 endpoint/凭证合同；wire version 在每个 socket 的 HELLO 中另行协商。旧对端兼容尝试只发生在握手阶段，不重发业务请求。控制面的新实例字段也仅发送给明确声明支持的 Gateway。

在应用插件初始化期间注册 Node 回调，onReady 前冻结；重复名、模式冲突、冻结后注册会使初始化失败。嵌入模式不提供这些托管能力。Go 与 Node 各有 operation 命名空间，可以使用相同名称。

~~~ts
export default async function (app) {
  app.polyrouteGo.registerJson('catalog.lookup', async (input, { signal }) => {
    return lookup(input, signal)
  })
  app.polyrouteGo.registerBytes('image.decode', async (bytes, { signal }) => {
    return decodeImage(bytes, signal)
  })
  app.polyrouteGo.registerStream('archive.echo', async (stream) => {
    for await (const chunk of stream) {
      await new Promise((resolve, reject) => {
        stream.write(chunk, error => error ? reject(error) : resolve())
      })
    }
  })
}
~~~

Node 的 stream(name, options) 返回原生 Duplex，options 使用相同的 timeoutMs / AbortSignal。读写可同时进行；end() 只半关闭本方写方向，仍可读取回复。应逐块写入并遵守背压。累计流长度可超过 1 MiB，但不是无界缓存，也不是无限调用时长。读取 EOF 后仍须等待 node:stream/promises 的 finished(stream)，完整成功还需要协议终态及确认。

## Go 注册入口与文件路由 helper

register 可以单独使用，也可与原有 operations 共存：

~~~ts
gateway: { bridge: { register: [{
  package: 'example.com/shop/internal/bridge',
  function: 'RegisterBridge',
}] } }
~~~

注册入口使用应用自有的结构接口，不导入生成的包。接口须有以下六个方法，签名由 Go 编译和注册检查共同校验：

~~~go
type Registrar interface {
    HandleJSON(string, func(context.Context, []byte) ([]byte, error)) error
    HandleBytes(string, func(context.Context, []byte) ([]byte, error)) error
    HandleStream(string, func(context.Context, io.Reader, io.Writer, func() error) error) error
    CallNodeJSON(context.Context, string, []byte) ([]byte, error)
    CallNodeBytes(context.Context, string, []byte) ([]byte, error)
    CallNodeStream(context.Context, string, io.Reader, io.Writer, func() error) error
}

func RegisterBridge(r Registrar) error {
    bridgeclient.Install(r)
    return r.HandleStream("archive.convert", func(ctx context.Context, in io.Reader, out io.Writer, closeWrite func() error) error {
        return r.CallNodeStream(ctx, "archive.echo", in, out, closeWrite)
    })
}
~~~

Go 流支持并发一个 Reader 和一个 Writer；closeWrite() 只半关闭本方输出。应用提供的 Reader/Writer 也应响应所属 context；忽略取消的应用 I/O 由进程关闭预算兜底。

文件路由通过应用自己的 internal/bridgeclient 包使用回调。helper 定义最小结构接口，进程内安装一次，只保存 facade，不保存 endpoint、凭证或连接：

~~~go
package bridgeclient

import "context"

type Client interface {
    CallNodeJSON(context.Context, string, []byte) ([]byte, error)
}

var client Client

func Install(c Client) {
    if client != nil { panic("Bridge client already installed") }
    client = c
}

func Lookup(ctx context.Context, input []byte) ([]byte, error) {
    return client.CallNodeJSON(ctx, "catalog.lookup", input)
}
~~~

Go 文件路由调用 bridgeclient.Lookup(r.Context(), input)。没有关联 Node session 的 context.Background() 返回 unavailable，不选择最近连接的 Node。

注册函数可能在构建发现、候选验证和正式进程中分别运行，只应声明 handler 和安装进程内 helper。注册期间的 Bridge 出站调用会被拒绝，即使应用忽略错误也会阻止构建。任意应用 Go 代码仍可产生文件或网络副作用，注册执行不属于隔离环境。发现目录和正式目录的名称/模式不一致时拒绝启动；冻结后不可增补 handler。

## 实例、恢复与流额度

Supervisor 为每个 Node child 分配新的随机 nodeInstanceId，与 nodeArtifactId、generationId 分开。公开 Go 请求进入 Gateway 时捕获具体 Node session；Node 发起 Go operation 时也把自身 session 放入 Go context。旧请求、旧回调和旧流不迁移到新实例。Node-only 更新不重建 Go Gateway。

切换后新请求使用新 Node，旧 Go 请求在有限排空窗口内仍可回调旧 Node。超过排空预算、断连或退出时，旧调用失败，不回退到新 Node。候选握手失败、能力不足、确认身份不匹配不能提交代次。

受管理 v3 IPC 断开后重新认证并恢复冻结的 handler 目录，保留 Node instance、产生新 session ID。Gateway 恢复重绑同一 Node 也使用此流程；旧 unary/stream 失败且不重放，之后的新调用才使用新会话。认证失败采用有界退避。同步 stream() 在会话尚未恢复时返回 unavailable 并触发认证；调用方须在认证恢复后发起新操作。

- 双向各自初始窗口和单块 DATA 上限均为 64 KiB；应用实际消费后才返回 CREDIT。
- 每会话最多 32 条流，每 Go Gateway 最多 64 条流；忽略取消的 handler 不会提前释放执行额度。
- v3 会话的共享 payload/流缓存预算为 8 MiB；承诺的接收窗口提前预留，后来 unary 不得占用。等待写出的 buffer 到实际写完前仍计费。
- 控制帧使用独立的有界 writer 预留；CANCEL 不会被其他流的 DATA 队列挤出。HALF_CLOSE、ERROR、END、终态 ACK 保持本流发送顺序。
- shutdown 拒绝新请求、取消活动调用并有限排空。IPC EOF 是会话失败；单条流 HALF_CLOSE 不关闭 Named Pipe/UDS。

ReScript 的 PolyRouteGo.res 提供 registerJson/registerBytes/registerStream、stream/streamWithOptions、reader/readStream、writeStream/endStream、completeStream、cancelStream。读写使用原生异步迭代器及回调的 Promise 包装，没有第二套流控状态机。读写应并发，最后 await completeStream；只读到 done 不代表协议终态完成。

不提供持久续传、跨进程流迁移、消息总线、自动业务回滚或 exactly-once。

## Unary 容量、取消与故障

- JSON 编码后的 UTF-8 和 bytes 的单向 payload 各上限 1 MiB，metadata 上限 4 KiB。JSON 必须无损：拒绝 bigint、Date、不安全整数、非有限数及会被静默丢弃的值；大整数使用十进制字符串，时间使用带时区的 RFC 3339 字符串。
- 每连接最多等待 256 个调用、wire 在途 64 个；payload 信用 8 MiB，writer 另有 8 MiB。达到任一限制可提前拒绝为 overload，不能把 256 理解为所有 payload 都一定可入队。
- 默认总调用预算 5 秒，可指定 1..30000 毫秒；排队也消耗预算。queued 取消立即释放，已发送调用的信用要到终结响应或连接关闭才回收。
- AbortSignal 和超时向 Go context 发出协作式取消。已发生的副作用不会回滚；函数忽略取消可能继续工作。业务调用不自动重试或重放。原始 standalone v2 client 仍为单会话；受管理 facade 可重新认证后续新调用。

GoBridgeError.kind 为 input、business、timeout、cancelled、overload、protocol 或 unavailable；code 提供协议错误类别。应用函数返回普通 Go error 会被映射为 business，协议不暴露其任意内部错误文本；业务可预期的结构化结果应由应用定义 JSON/bytes 响应。

连接绑定 Gateway artifact、随机实例 session 和独立凭证。Node-only 更新保持 Gateway；Go 替换、崩溃恢复和 rollback 通过 Supervisor 准备并认证目标连接后才替换稳定 facade。IPC 会话失效时，在途和排队调用失败；后续新调用最多等待一次重新认证，业务调用只发送一次。新 Node Runtime 进程启动自己的 facade；旧进程的在途调用、连接和应用内存不会移交或重放。凭证不进入 Manifest、产物、stdout 或日志。

## 从 HTTP Bridge v1 迁移

旧配置和调用示例仅用于识别要修改的位置，不能在当前运行时继续使用：

~~~ts
// 旧：删除此配置与 request 调用。
gateway: { bridge: { routes: [{
  method: 'POST', path: '/quote',
  package: 'example.com/shop/internal/pricing', function: 'QuoteHTTP',
}] } }
const response = await bridge.request({ method: 'POST', path: '/quote', json: { sku: 'A1', quantity: 2 } })
const quote = await response.json()
~~~

改为上面的 operations 配置和 context/bytes Go 函数，再使用：

~~~ts
const quote = await bridge.callJson('pricing.quote', { sku: 'A1', quantity: 2 })
~~~

公开 net/http handler 可继续保留，并调用同一个领域函数；HTTP status/header 由该 adapter 自己处理。删除 gateway.bridge.maxRequestBodyBytes、maxResponseBodyBytes 和 requestTimeoutMs，改用固定 payload 限制及每次调用 timeoutMs。gateway 自己的公开 HTTP 限制仍有效。

构建为旧字段给出带路径的迁移诊断；TypeScript 类型不再提供 request，JavaScript 迁移 stub 拒绝并返回 BRIDGE_V1_REMOVED。旧 startup v1 不会降级 HTTP。旧性能基线必须在记录的历史提交运行，不代表当前生产 facade。

## 验证范围

现有实现阶段在 Windows x64、Node 24.13.0、Go 1.26.3 上实跑生成 Gateway、真实 CLI 生命周期、正式 ReScript binding、双向 stream、Go→Node 回调、第三方 Go 包安装和独立打包安装，记录见 [Bridge v3 实现与验证](superpowers/specs/2026-12-15-bridge-v3-results.md)；更早的 unary 基线见[阶段 C 结果](superpowers/specs/2026-12-12-go-bridge-ipc-runtime-c-results.md)。

`0.3.0` 版本与文档整理不重新执行上述检查。Linux/macOS 的 UDS 真实权限/清理与 Go race 仍须以对应提交和平台的实际结果为准；不能把交叉编译、Windows 测试或版本号变化当成新平台验收。

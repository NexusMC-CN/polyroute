# Go Bridge 使用与迁移

Bridge 将私有业务 operation 编译进 Go 应用 Gateway，供 TypeScript、ReScript 和 Fastify 插件调用。preview.2 的常驻公开入口不加载业务 Go 代码，私有 Bridge 仍直接连接对应应用进程。生产接口为 v2 本机 IPC：Windows Named Pipe 或 Linux/macOS UDS。公开 HTTP/WebSocket/SSE 继续使用各运行时原生接口；Bridge 只处理 unary JSON/bytes，流式 Bridge 另立后续里程碑。CLI 管理的公开入口当前使用 HTTP/1.1；HTTPS 证书终止和 HTTP/2、HTTP/3 由前置代理处理。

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

无 operations 时不创建业务 listener。Windows 启用 Bridge 时，当前固定要求 Go 1.26.0+、go-winio v0.6.4 和 x/sys v0.49.0；缺少依赖时先按[依赖指南](dependencies.md)显式安装。构建不会修改用户的 go.mod、go.sum、go.work 或 go.work.sum。

## TypeScript 与 Fastify

~~~ts
import type { Handler } from '@nexusmc/polyroute'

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

bytes 是 Uint8Array 的 opaque binding；提供 byteLength、byteAt、abortController、signal 和 abort。WithOptions 方法接受 timeoutMs 和 signal，与 TS 使用同一客户端。真实 ReScript 编译、取消及 npm/Go Protobuf 互操作见本轮验收测试。

## 容量、取消与故障

- JSON 编码后的 UTF-8 和 bytes 的单向 payload 各上限 1 MiB，metadata 上限 4 KiB。JSON 必须无损：拒绝 bigint、Date、不安全整数、非有限数及会被静默丢弃的值；大整数使用十进制字符串，时间使用带时区的 RFC 3339 字符串。
- 每连接最多等待 256 个调用、wire 在途 64 个；payload 信用 8 MiB，writer 另有 8 MiB。达到任一限制可提前拒绝为 overload，不能把 256 理解为所有 payload 都一定可入队。
- 默认总调用预算 5 秒，可指定 1..30000 毫秒；排队也消耗预算。queued 取消立即释放，已发送调用的信用要到终结响应或连接关闭才回收。
- AbortSignal 和超时向 Go context 发出协作式取消。已发生的副作用不会回滚；函数忽略取消可能继续工作。调用没有 exactly-once 保证，客户端不自动重试、重放或低层重连。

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

本轮在 Windows x64、Node 24.13.0、Go 1.26.3 上实跑生成 Gateway、真实 CLI 生命周期、正式 ReScript binding 与 Protobuf、第三方 Go 包安装和独立打包安装。Linux/macOS 的 UDS 真实权限/清理与 Go race 仍是未执行的平台门槛；不能把交叉编译或 Windows 测试当成对应平台运行验收。完整命令和结果见阶段 C 结果记录。

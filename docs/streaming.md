# 公开 WebSocket 与 SSE 路由

适用版本：`0.3.0`。[文档目录](index.md) · [部署指南](deployment.md) · [Go Bridge](bridge.md)。公开流与私有 IPC stream 是不同接口。

WebSocket 和 SSE 与普通 HTTP 共用 Gateway 的一个公开端口、路由冲突检查和中间件。Go 路由仍由 Gateway 执行；其他路由由 Fastify 原生选择，Node 的拒绝、404 或 handler 错误不会回退到 Go。

私有 [Go Bridge v3](bridge.md) 另提供进程间双向 bytes stream 与 Go→Node 回调，保持 v2 unary 兼容。Bridge 流使用每方向 64 KiB credit、会话共享内存额度及逻辑半关闭；它不经过公开路由。Node 使用原生 Duplex，Go 使用 io.Reader/io.Writer/closeWrite，ReScript 使用同一客户端的薄绑定。旧流固定进入时的 Node session，断连不迁移、不续传、不重放。公开流和私有 Bridge 均不接管 HTTPS 证书；TLS/H2/H3 由前置代理处理。

## Fastify WebSocket

在应用中安装 @fastify/websocket，按原生 Fastify 顺序先注册插件，再注册应用路由。应用配置示例：

~~~ts
export default {
  plugins: [
    { name: 'websocket', module: '@fastify/websocket' },
    { name: 'realtime', module: './realtime.mjs' },
  ],
}
~~~

realtime.mjs 使用插件的原生 API：

~~~js
export default async function realtime(app) {
  app.get('/socket/:id', { websocket: true }, (socket, request) => {
    socket.on('message', (message, binary) => {
      socket.send(message, { binary })
    })
  })
}
~~~

连接到 Gateway 公开地址的 /socket/alice。插件参与正常的私有构建发现与冻结路由目录；鉴权、params、hooks 和插件封装作用域保持 Fastify 的行为。消息、容量限制、心跳与业务协议由应用和所选 WebSocket 库处理。

## Fastify SSE

TypeScript 文件路由也可直接操作原生 reply：

~~~ts
import type { Handler } from '@nexusmc-cn/polyroute-typescript'

export const GET: Handler = (_request, reply) => {
  reply.hijack()
  reply.raw.writeHead(200, { 'content-type': 'text/event-stream' })
  reply.raw.write('data: ready\n\n')
  const timer = setInterval(() => {
    reply.raw.write('data: tick\n\n')
  }, 1_000)
  reply.raw.once('close', () => clearInterval(timer))
}
~~~

ReScript 路由使用相同 Node Runtime，可通过原生 Fastify/Node binding 采用相同写法。长时间或高流量的发送应遵循 Node stream 的背压规则；连接关闭时清理定时器、订阅和业务任务。

## Go 原生流

Go 使用普通 net/http handler，例如 SSE：

~~~go
func GET(w http.ResponseWriter, r *http.Request) {
    w.Header().Set("Content-Type", "text/event-stream")
    if _, err := fmt.Fprint(w, "data: ready\n\n"); err != nil { return }
    if err := http.NewResponseController(w).Flush(); err != nil { return }
    <-r.Context().Done()
}
~~~

WebSocket 可使用应用自己的 Go 库，例如 github.com/gorilla/websocket；使用[显式依赖安装流程](dependencies.md)安装到现有模块，再在 handler 中调用库的 Upgrade。Gateway 不要求专用 SDK。中间件包装 ResponseWriter 时，保留需要的 http.Flusher / http.Hijacker，并为 ResponseController 提供 Unwrap() http.ResponseWriter。取得 hijacked 连接后，由应用和 WebSocket 库负责其原生连接读写及关闭。

## 超时、断开与更新

通过 Nginx/Caddy 部署时，由前置代理终止 HTTPS/H2/H3，再用 HTTP/1.1 访问 PolyRoute。WebSocket 应保留 Upgrade/Connection；SSE 关闭代理 buffering 并设置业务合适的读超时。真实 scheme/IP 需要显式的 `ingress.trustedProxies`，最后一跳代理覆盖单个 XFF IP 和 `http|https` XFP；配置与 Nginx 示例见[运行代次](runtime.md)。

gateway.requestTimeoutMs 继续限制普通请求及流建立前的等待。仅设置请求 Accept 或 Upgrade 头不会关闭预算。SSE 成功 Flush 到下层 writer 或成功连接升级后才停止该普通请求计时；仅 WriteHeader、缓冲的小正文或刷新失败仍保留预算。Go SSE handler 应显式 Flush，Fastify 代理使用原生流式 Flush。请求体大小限制保持生效；应用通过原生 context、socket 或插件设置的超时始终保留。

SSE 首次 Flush 和后续事件直接传输；代理不累积完整响应，也不解码并重组 WebSocket 消息。客户端断开会结束代理的上游连接，Go SSE 的 request context 和 Node response 的 close 事件可用于取消业务工作。

活动流固定在请求开始时的代次和后端。Node-only 更新通过健康检查后，新连接进入新 Node Runtime，不重编译或重启 Gateway；旧 Node 关闭时，插件先执行原生关闭，独立 Runtime 最多等待约 1 秒后断开剩余 HTTP/升级 socket，Supervisor 另有 3 秒进程退出上限。嵌入到应用现有 Fastify 实例时，宿主继续控制关闭策略。

`0.3.0` 沿用稳定入口架构：正常 Go 更新由入口切换新请求，旧流仍固定原 Go/Node，旧代排空期限后断开；公开 listener 不因应用 Go 变更而重启。旧 `0.1.0-preview.1` 架构切换、稳定入口自身升级/崩溃仍可能中断公开端口。流不跨进程迁移或重放，客户端应按 WebSocket/SSE 的原生方式重连；更新失败恢复原目标与代次指针，候选检查和排空边界见[运行代次](runtime.md)。

从 0.1.0-preview.1 起，Supervisor 通过认证、loopback-only 控制通道停止 Gateway：先停止公开接入，普通 HTTP 最多等待约 1 秒；到期后结束剩余 HTTP/SSE 和升级连接。Gateway 排空完成后才停止 Node，避免先结束代理后端而打断可完成的响应。控制失败或旧产物没有该接口时退回进程结束；Supervisor 另有 3 秒强制退出上限。该机制不保证强制停止或崩溃时排空，也不承诺发送应用级 WebSocket 关闭帧或迁移连接。

## 验证入口与记录

以下说明现有测试的覆盖目标；`0.3.0` 文档整理未执行这些用例。各轮实际结果和平台限制见[开发进度](progress.md)与[版本说明](releases/0.3.0.md)。

packages/go/test/gateway/stream.integration.test.ts 使用真实 Gateway 可执行文件、Fastify 插件、Gorilla handler 和 ws 客户端，覆盖双运行时握手、文本/二进制/空消息、分片期间的 ping/pong、私有 header、SSE 增量传输与取消、Node-only reload、旧流关闭预算和 Gateway 停止。packages/go/test/gateway/stream.test.ts 另验证 writer 能力、普通超时和业务 context 超时组合。

packages/go/test/gateway/lifecycle.test.ts 覆盖直接/候选激活两条启动路径、控制鉴权与方法、公网拒绝、普通请求完成和 SSE/升级连接有界终止。packages/cli/test/command/lifecycle.test.ts 从真实 CLI 应用验证关闭期间 Go 与 Node 在途响应均能完成。

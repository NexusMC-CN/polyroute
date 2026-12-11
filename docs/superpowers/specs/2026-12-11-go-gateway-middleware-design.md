# Go Gateway Middleware 设计

**状态：** 2026-12-11 用户已确认实施。本设计的配置、Go 编译与请求链已实现，本地完整验收记录见 docs/progress.md；实施计划为 docs/superpowers/plans/2026-12-11-gateway-middleware.md。

**设计原则：** PolyRoute 遵循 Fastify 的设计哲学：“Make the simple things simple, and the complex things possible.” 常见处理直接使用 net/http handler 和 Fastify 原生插件；跨 Runtime 的复杂请求策略使用可组合的 net/http middleware，不另造 DSL、框架级 hook registry 或依赖 SDK。

## 目标

- 让一次 Gateway middleware 对 Go handler 和 Fastify Node Runtime 请求都生效。
- 允许认证、响应短路、标准请求和响应 header 操作，以及明确的路径 rewrite。
- 保留 Go Gateway 的公网 route selector、Fastify 的 Node route selector、私有 Header 防护、last-good generation 和 Go module 映射规则。

## 非目标

- 不支持动态装载 Go middleware、请求期间注册 hook、以 Go middleware 代替 Fastify 插件，或让 middleware 注册路由。
- 不改变 route overlap/conflict 规则，不增加通用 matcher DSL，也不启用缓存或 ISR。
- 不创建 nextjs.org/go 风格 SDK，不自动编辑用户的 go.mod / go.work。

## API 与配置

使用普通 Go 组合签名：

    type Middleware func(http.Handler) http.Handler

PolyRoute 配置只列出 Go package import path 和该包的导出函数名，按数组顺序注册：

    gateway: {
      middleware: [
        { package: 'example.com/shop/internal/httpmiddleware', function: 'Authenticate' },
        { package: 'example.com/shop/internal/httpmiddleware', function: 'Audit' },
      ],
    }

生成 Gateway 按配置将函数赋给 []func(http.Handler) http.Handler 并组合。第一个 middleware 最外层，最后一个最接近 Gateway dispatcher。middleware 使用 Go 标准库处理 headers、cookies、redirect、request body 和 context；应用密钥通过应用运行环境读取。每个符号必须在应用现有 module/workspace 中可解析，并由 Go 编译器验证其函数签名。依赖 package/module 必须已由应用管理；PolyRoute 不添加或替换用户的 module 文件。

基础 Go route 仍只需普通 GET(w, r) handler；不必为了修改一个响应头、校验一路由参数或注入一个 handler 手写全局 middleware。现有 Fastify 插件保持 Node-only。只有确有跨 Go/Node 共享需求时，应用才在 gateway.middleware 声明一条策略。

## 请求顺序与路由归属

1. loopback control listener 与 /livez、/readyz 等探针继续走现有 Gateway 专用处理，不进入应用 middleware；Node 私有 readiness URL 仍拒绝公网访问。
2. 对公开请求严格验证原始 URL 和路径，清除所有大小写不敏感的 x-polyroute-* request headers，给原始 body 加 Gateway 限制，并创建继承客户端取消的 Gateway request deadline。
3. 按配置顺序运行 Go middleware 链。middleware 可以直接写响应并结束，也可以调用 next。它对 Go routes 和 Node/Fastify routes 一视同仁。middleware 可以读取已受限的 body；如继续 dispatch，必须遵循 net/http 约定恢复未消费的受限 body。不得用未经限制的新 Body 取代 ingress Body，也不得用 context.Background/TODO 等丢失客户端取消或 Gateway deadline 的 Context 替换 request Context。增加 Context values 时要以当前 request.Context() 为父级。
4. 链尾的唯一 Gateway dispatcher 再对 middleware 最终产生的 request path 做严格校验，然后按最终 method/path 选择 Go handler；没有 Go 命中时才把请求送到 Fastify。Node 404/handler failure 不会回退到 Go。Node Runtime 保留原生路由选择和 Manifest 路由注册对账。每个请求固定 ingress 时的 runtime snapshot，reload 不会使链内一次请求混用两个代次。
5. Node 转发边界再清理 middleware 写入的私有 Header，并仅由 Gateway 注入 Node token、request ID 和一次性 miss challenge 等内部数据。Node 在执行应用 hooks/handlers 前从 headers 与 rawHeaders 同时删除 challenge，仅其 root-level 真实 router miss 处理器能将 challenge 写回私有响应标记；Gateway 只有在标记与本请求 challenge 精确匹配时才把它当作 router miss。出站响应不得泄露 x-polyroute-*；响应过滤器需要保留普通 Go/Node streaming 和 Go ResponseWriter 的标准可选接口。

认证拒绝在 middleware 当前层直接返回 status/header/body，不会触发另一语言或另一条路由作为 fallback。middleware 链内由最后的 next dispatch 负责 method/path 最终匹配；框架不在 middleware 前冻结 Handler selection。

## URL rewrite

路径重写发生在 Go middleware 链中，之后由 Gateway dispatcher 按 rewrite 后的 path 重新匹配。第一版只支持应用内 path rewrite：必须是相对公开端口根的路径；保留原 HTTP method、query、host、headers、body 和 request context。重写后同步 URL.Path、RawPath（如果适用）与 RequestURI。

对原始和重写后的路径均拒绝坏编码、编码 / 或反斜杠、点段、绝对 URI、控制字符，以及 Gateway health/readiness 和 internal control 保留路径。rewrite 不能绕过 Fastify 原生路由与 Manifest 对账、body/deadline 限制或访问 control listener。路径与 query 不允许暗中互换：query 默认原样保留；query 改写如被需求证明再单独定义。

http.Redirect 直接写响应，不属于内部 rewrite。标准 http.Request 也允许 middleware 修改其他 request 字段；改变 method 后 Gateway 按最终 method 重新选择 Route，不能在 middleware 前缓存旧 handler。

## 构建、代次与失败

Middleware import path、函数顺序、对应 Go package 源码、其项目内依赖、Go module/workspace metadata、工具链与 Gateway 模板共同进入 Gateway artifact identity。goRegistryId 继续只表示已编译 Go route registry；middleware 改变 gatewayArtifactId，进而产生新的 generation 并按已有 Go update 流程重建 Gateway。Node-only 插件、handler 或资源更新不改变 middleware，仍复用 Gateway。

生成 Gateway 在所属模块中 import 已验证的 middleware packages；Go package/build constraints/embed 和 internal 规则必须在写入、build、readiness 与 publication 前验证。更新失败时保留上一代可执行文件、Node child 和 active generation；不改写用户 go.mod / go.work。

## 验收门槛

- 仅 Go GET handler 时可用普通 handler API 设置响应 header，既不创建 middleware DSL 也不要求额外 SDK。
- 一个认证 middleware 对 Go 与 Fastify 请求都能拒绝并返回自定义 response；调用 next 时两个 Runtime 原有路由归属保持不变。
- 设置、删除 headers 和 cookies 对两种 Runtime 一致生效；顺序严格为外到内，响应 unwind 顺序与 Go net/http 链一致。
- Go handler 和 Go middleware 都无法将保留的 x-polyroute-* response headers 暴露给公网；Node request 以 Gateway 私有 token 转发，外部伪造和 middleware 伪造的内部 request headers 均不起作用。
- 初始 request body 由 Gateway 限制，request deadline/client cancellation 传至 Go 和 Node；middleware 读取后若继续 dispatch，未消费内容仍受限，恢复方式符合 net/http body 约定；分离或无限重置 body/context 属于 middleware 契约违规。
- 显式 Node handler 伪造旧 miss-marker 字面量或未获 challenge 时，不得被 Gateway 当成 router miss；未知 path 没有 Go/Node Allow methods 时 OPTIONS 继续返回 404。
- 合法 /old → /new rewrite 对 Go 和 Fastify routes 都按新路径匹配，原 query/method/body 保留，Fastify Route ID/params 与最终 route 一致。
- malformed、encoded-separator、dot-segment、保留路径 rewrite 不执行 handler；/readyz、/livez、私有 readiness 和 control listener 不能受 app middleware 接管。
- Middleware source/order 变化更新 gatewayArtifactId，保持 goRegistryId 路由语义稳定；Node-only updates 不编译或重启 Go。
- 构建和发布故障保持 active generation；Go 同目录 helper、internal、embed、build tags、go.work、跨平台 pure-Go 构建继续通过现有验收。

## 实施边界

middleware 已获得用户实施授权，按照独立 middleware 实施计划交付。Go package 由现有 module/workspace 解析，依赖文件、embed 资源和顺序均参与 Gateway identity；构建前检查 internal 根及嵌套 module，生成时使用独立 staging，Go 编译完成后再次核对输入身份。Go route registry 不混入 middleware 身份。

依赖检查与实际编译使用相同 module 模式：保留 Go 的自动 vendor 选择和显式 GOFLAGS=-mod=vendor，其余使用 readonly 防止改写用户 module。vendored 源码和 vendor/modules.txt 参与 middleware 指纹，应用维护的 vendored 修改不会被 module cache 静默替代。

入口在执行应用链之前应用 body limit 和继承客户端取消的 deadline；丢弃当前 Context 的请求在最终 dispatch 处被拒绝。入口 MaxBytesReader 使用原始 server writer，超限的未结束 chunked body 会标记连接关闭。query、host 与原始请求固定，框架在最终 dispatch 时同步 RequestURI。公网响应过滤保留 headers 和 trailers，保留 Flusher、Hijacker、Pusher、io.ReaderFrom、io.StringWriter 和 ResponseController 的常见使用方式，包括 FlushError 错误传递。应用直接接管 hijacked 连接后发送的原始字节由应用负责。

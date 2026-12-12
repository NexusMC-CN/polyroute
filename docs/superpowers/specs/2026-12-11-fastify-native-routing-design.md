# Fastify 原生路由与 Gateway 分流设计

**状态：** 2026-12-11 用户确认 Go Gateway 保留唯一公网入口、Node 路由由 Fastify 原生匹配。本规格更新路由所有权、插件接入和动态路径约定。

**设计原则：** 在 PolyRoute 实践 Fastify 的 “Make the simple things simple, and the complex things possible.”：基础 Go/Node handler 使用各自原生 API；复杂的跨 Runtime request policy 放在 Gateway 共享 boundary，不要求单语言 route 搭建新扩展子系统。

## 请求流和路由所有权

公网请求先到 Go Gateway。Gateway 只在 Go 路由表匹配；命中 Go 有效方法时调用编译进 Gateway 的 Handler，其余请求转发到受令牌保护的 loopback Node Runtime，由 Fastify 自己选择 Node、用户应用或插件路由。Gateway 不为 Node 请求计算 Route ID/params；Node 不校验 Gateway 选出的 Node route。Fastify 返回 404/handler 错误后绝不回退到 Go。

Go 路径命中但方法不匹配时，先让 Fastify 处理，避免挡住 Node 上同路径的其他方法。若没有 Go OPTIONS handler，且任一 Go/Fastify route 提供有效 methods，Gateway 在已验证的 Fastify router miss 后自动返回 204；Allow 合并 Go 与 Fastify methods、隐式 HEAD 及 OPTIONS。显式 Go 或 Fastify OPTIONS handler 和应用自定义错误响应优先。没有任何 route 的 path 仍返回 404。Node miss marker 必须与 Gateway 为当前 loopback 请求生成的一次性 challenge 完全相符；challenge 在 Node ingress 处从 headers 与 rawHeaders 删除，不可由普通 handler 偶然伪造。其他方法下，Fastify 返回 404/405 时，Gateway 将 Go 可用方法与 Fastify 的 Allow 合并，必要时把 404 改为 405。GET 的隐式 HEAD 计入有效方法；显式 HEAD 优先。Gateway 在分流前仍执行现有严格 URL 校验：segment 解码一次，拒绝坏编码、编码斜杠/反斜杠和点段，保留大小写与尾斜线规则。

## 跨 Runtime 冲突

Core 是统一路由语法、规范化和冲突检查的唯一所有者；Go 与 Fastify 分别使用自己的原生 matcher。对同一有效方法，跨 Runtime 路径交集必须有确定所有者。Go 路由更具体时 Gateway 可以执行，Node 的宽泛 wildcard 可作为 fallback，例如 Go /users/:id 与 Node /* 静态资源路由。Fastify route 比 Go route 更具体、同形或无法唯一确定所有者时，构建拒绝；例如 Fastify GET /users/me 不得被 Go GET /users/:id 抢先。GET 与 HEAD 按有效方法计算冲突。Fastify Runtime 内仍由 Fastify 决定 static、param、wildcard 优先级。

继续使用现有 Go matcher，不把 Go ServeMux 作为权威 matcher：ServeMux 的交叉 pattern 冲突、路径重定向清理和 percent-decoding 与现有契约不同。Go 最低版本仍为 1.26。

## 动态路由约定

Fastify route pattern 使用 :id 与末尾 wildcard *。目录扫描优先采用 @fastify/autoload routeParams 约定：启用动态目录时，_id 映射为 /users/:id；既有 [id] 目录暂作兼容别名。Go 的单段动态路由已支持 PathValue("id")，需保留并验证。Next.js 的方括号 catch-all 目录不是 PolyRoute 目录规范；插件声明可使用 Fastify 支持且 Core 可检查的末尾 wildcard。

## Fastify 插件接入

Node 侧唯一受支持的 Web 框架为 Fastify。普通 npm 后端库可以在真实 Node 模块中使用；npm 和本地扩展涉及 HTTP 路由与生命周期时使用原生 Fastify 接口。不修改 Fastify，不为 Express、Koa 等其他 Web 框架增加适配层或多框架应用托管。

Go 数据桥、完整 Node 扩展接入及 Fastify 路由发现契约见 [Go 数据桥与 Fastify 原生扩展范围规格](2026-12-11-go-bridge-fastify-extensions-design.md)。2026-12-12 已接入私有候选发现、目录冻结和正式启动对账；当前以两份 2026-12-12 执行计划和兼容性结果记录为验收证据。

插件以 Fastify 原生 callback/async plugin 签名注册，Runtime 调用 instance.register(plugin, options)，保留配置顺序、encapsulation、fastify-plugin metadata、依赖检查和版本校验。模块支持应用 package scope 的 CommonJS 默认导出、ESM 默认导出和显式 named export；不再维护替代 Fastify 的 hooks/decorators/context API。

公共包同时导出可嵌入的 polyroute Fastify plugin，接受预构建代次的 manifestPath 和原生 RuntimePlugin callbacks；embedded 模式不要求 Gateway token、不创建监听器，不接管宿主 listen 生命周期。它在 Fastify 子作用域中注册 Manifest routes，因此可继承宿主 decorations/hooks。标准 CLI 仍使用独立 Node child 与 Gateway 私有令牌。

配置中的插件项包含 module、可选 export、JSON options、可选 routes 声明和 include 映射。CLI 构建在私有 Node 中发现实际路由，通过 Core 校验后冻结最终目录；自动路由由 namespace/path 派生稳定 ID。显式 routes 保留其 ID 并作为必须存在的断言；正式启动和 rollback 精确核对冻结目录。重复、缺失、目录漂移或跨 Go/Node 冲突拒绝就绪或发布。直接嵌入模式仍严格使用提供的 Manifest。

原生 OPTIONS * 经真实 CORS/Gateway fixture 证明后保留原始 pattern；constraints 和后置 onRoute 改写 URL/method 当前拒绝，不把无法证明的规则退化为其他路径。

include 将 @fastify/autoload 的 dir、@fastify/static 的 root 等项目文件或目录快照到不可变 Node generation，并在注册前改写对应 option 路径。路径、文件名与内容进入 Node artifact/input fingerprint 和 watcher；rollback 读取旧代次快照。未声明的 fs 路径、动态 import、下载内容和外部服务不自动跟踪。npm 插件仍从用户 node_modules 解析，lockfile、peerDependencies、Node API 和外部服务是运行前提。

真实验收 fixture 覆盖 @fastify/autoload routeParams:true、_id、CJS/ESM 子插件和 Manifest 声明；@fastify/static wildcard、root include、GET/HEAD、MIME、404 和不安全路径，并通过 Go Gateway 公网端口测试。

## 兼容承诺和验收

使用 Fastify v5，提供原生注册能力，不承诺任意社区包无条件兼容。CI 用代表性插件 fixture 验证。Go 命中仍由 Go Handler 执行；未命中 Go 的 Fastify/autoload/static 请求由 Fastify 原生路由处理；Node 404 不回退 Go；Node-only 插件或资源变更不触发 Go 编译，rollback 使用旧 Node 资源快照。

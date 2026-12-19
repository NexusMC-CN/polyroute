# PolyRoute Fastify 插件集成设计

> `2026-12-11-fastify-native-routing-design.md` supersedes this draft on Gateway/Node routing ownership and plugin routing behavior. Current contract: Go Gateway matches only Go routes; Fastify matches all Node and plugin routes; Node 404 never falls back to Go.

## 背景与目标

PolyRoute Node Runtime 已经使用 Fastify，但现有 `PolyRoutePlugin.register(context)` 是一个自定义的精简接口：hooks 与 decorators 直接写到同一个 Fastify instance 上，CLI 配置没有插件入口，Node 子进程也没有加载应用插件。因此它既没有原生 `fastify.register()` 行为，也没有真实 Fastify encapsulation。

首版目标是复用原生 Fastify v5 插件契约，让应用既能安装 Fastify 社区插件，也能发布自己的 npm Fastify 插件扩展。插件模块同时支持 CommonJS 与 ESM。此支持只承诺插件声明的 Fastify 主版本和 Node API 在当前 Node 24 Runtime 下可解析、可注册；不承诺任意第三方包、任意外部服务、native addon 或不兼容版本必然可用。

Fastify 的 `register()` 提供标准依赖顺序和封装；`fastify-plugin` metadata 可按 Fastify 约定选择性打破封装。[Fastify encapsulation](https://fastify.dev/docs/latest/Reference/Encapsulation/) · [Fastify plugin guide](https://fastify.dev/docs/latest/Guides/Plugins-Guide/)

## 应用配置与模块加载

`PolyRouteConfig` 增加静态 `plugins` 声明。每项包含应用根相对路径或 npm module specifier、可选的 named export、可 JSON 化的 Fastify 注册 options，以及可选的公开 route declarations。用户项目中普通模块也按 module specifier 加载，因此可作为可复用的私有扩展发布。插件模块不被聚合到另一个运行时中，Node child 在本机加载用户安装的模块。

模块解析以用户应用的 package scope 为 parent，遵循 Node 的 ESM `exports.import` 条件并使用原生 `import()`。CommonJS `module.exports = plugin` 由 Node 的 ESM interoperability 作为 default export 加载；配置显式 named export 时加载所指定函数。模块加载结果必须是有效的 Fastify callback 或 async plugin。运行时检查 Fastify/plugin 版本约束错误，并保留原始注册诊断。

配置通过结构化数据传给 Node child，避免在 CLI 父进程中执行插件 register 函数，也避免跨进程传递 JavaScript functions。`options` 是 JSON 可表达值，作为非公开 runtime generation metadata 的一部分快照保存，使启动和 rollback 使用相同配置；密钥由插件 module 从 Node process 的环境变量读取，不写入 config、Manifest 或 generation metadata。应用本地 CommonJS/ESM wrapper module 可在自身 `register` 内构造 callback options，再调用第三方插件。此 wrapper 及其相对静态模块依赖进入 Node artifact closure；npm 插件代码和传递依赖继续由应用 package manager 安装、由应用 module tree 解析，并以应用锁文件描述的安装环境为运行前提。rollback 恢复声明和本地插件产物，但外部 npm module 仍从当前安装的 application node_modules tree 解析；恢复旧依赖版本要求用户安装对应 lockfile，generation 不复制 npm dependency tree。`@nexusmc/polyroute-plugin` 导出 Fastify v5 原生 plugin 类型、PolyRoute 静态 route 声明类型及配置验证 helper；它不重新定义第二套 runtime hook/decorator API。

每个模块/option/声明均校验明确错误。`options` 必须通过 structured clone/JSON 序列化验证。依赖顺序沿用用户配置顺序，Fastify 自己处理 `fastify-plugin` 提供的 dependency metadata 和版本兼容性。注册在 Node Runtime readiness 之前完成。

构建时只解析 plugin entry URL 并收集本地项目内的静态闭包，不执行 Fastify plugin。应用本地 plugin 文件及其静态相对依赖被复制到 immutable Node generation，并记录 entry artifact path；npm package specifier 保留为外部 module reference。Module/options/route declaration 的变更进入 Node input fingerprint。运行时从 generation metadata 读取 plugin descriptors，通过 Node child IPC 传递该 generation 的 JSON options。

## Fastify 原生 encapsulation

Node Runtime 在同一个受保护 Fastify instance 上调用 `instance.register(plugin, options)`，不复制 Fastify request/reply，也不把插件 hooks、decorators 转写到自定义 context。插件遵守 Fastify 默认封装：子插件中的 decorators/hooks 只作用于该子树；用 `fastify-plugin` 显式包装的插件按 Fastify 行为共享 decorate。PolyRoute 对每一个 Fastify context 都继承原有 token 校验与 Gateway route identity 校验；插件不得移除或绕过这些 protected checks。

正常 Fastify lifecycle hooks、decorators、error handlers、schema/serializer compilers、middleware adapters 等按原生 Fastify 启动顺序注册。Node HTTP Runtime 的请求/响应边界、最大 body size、连接行为仍由 PolyRoute/Gateway 配置约束；Fastify community plugin 不能更改外部 Gateway 路由选择规则。

## 插件公开路由与 Gateway Manifest

插件创建的公开 route 必须在 `polyroute.config.ts` 中静态列出稳定 route ID、HTTP method(s) 与完整路径。路径范围与当前 Gateway scanner 一致：静态段和单段参数；catch-all、任意 RegExp 与运行时才计算的未声明路由仍不支持。插件选项中的 prefix 以 Fastify 的有效路径为准，声明的路径也必须是最终外部路径。

编译期 Descriptor 与 runtime Manifest 各增加独立的 Plugin Node route 变体，保留来源 `pluginName` 与 stable route ID，不伪造 TypeScript/ReScript 源入口。route collision、method allow list、generation identity、Gateway selector 对 Plugin Node route 与其他 Node route 使用相同规则。插件 route 声明进入 Node artifact/generation fingerprint；更改声明走 Node-only Manifest reload，必须复用 Go Gateway executable。

Runtime 在插件 register 阶段通过 Fastify `onRoute` 记录实际 routes。每个声明 route 必须且只能匹配一个实际 `method/path`；每个未声明的新 route、重复匹配、声明缺失或方法/路径不一致都使 Runtime readiness 失败。匹配时 Runtime 在 Fastify route config 写入 PolyRoute route ID，Gateway 请求的 expected ID/params 再由根级受保护 hook 校验。因 Gateway 是唯一 public selector，这一步不能替换为 Node wildcard fallback。

插件不得在 Node Runtime ready 后修改外部 route table。Fastify 中插件本身是否可在启动期间延迟注册仍遵从其原生 plugin lifecycle；PolyRoute 在 `ready()` 校验完整 route set。

## 兼容范围与明确限制

- 支持 Fastify v5 callback plugins、async plugins、`fastify-plugin` 包装、CommonJS 默认导出和 ESM 默认/声明导出。
- 插件及其生产依赖必须已安装在用户应用并能从用户 package scope 解析；lockfile/package/plugin 输入变化触发新的 Node generation。
- 插件的 CJS/ESM 相对静态 imports、literal dynamic imports、literal `require()` 和静态资源纳入 Node input closure；computed module names、运行时 `fs` 路径和动态下载不承诺自动收集。
- Fastify 插件若在 Manifest 外新增 route、要求未声明外部路径、使用 WebSocket/upgrade、依赖 Fastify v4 私有 internals、与 Node 24 或 Fastify v5 不兼容，会明确失败或不属于预览兼容范围。
- 不声称“所有 npm 社区插件无条件工作”。提供可重复的 Fastify plugin compatibility smoke fixtures，并在后续加入经验证的插件清单。

## 验收门槛

- 通过 `@fastify/cors` 与一组本地 fixture 验证 CommonJS 和 ESM 模块加载；插件依赖和版本错误能保留清晰诊断。
- fastify-plugin wrapped plugin 的 decorate 可供 root Manifest route 使用；未包装的普通 plugin decorator/hook 只作用于原生子 scope；测试嵌套 register、前置依赖、callback 与 async 两种签名。
- 插件公开路由与声明精确一致时，通过 Gateway 同一公开端口到 Node plugin handler；同方法冲突、漏声明、未注册声明、参数路径不匹配与 ready 后新增路由均拒绝。
- 更改插件模块、options 或 route declaration 只重启 Node Runtime，保留 Gateway PID 与 goRegistryId；Go 输入不变。
- 配置 body limit 和 request timeout 覆盖 Go 与 Node Plugin routes；默认继续 1 MiB / 30 秒。
- 插件 API 的 `@nexusmc-cn/polyroute-plugin` 及用户配置沿用十个 package 名称后缀，不增加 workspace package。

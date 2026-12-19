# PolyRoute 三语言预览版设计规格

> 2026-12-19 npm scope 更新：以下十个包名保留原有 `polyroute*` 名称后缀，但统一使用 `@nexusmc-cn` scope。本文早期开发计划和验收记录保留原 scope 以保持历史准确性。

> 路由所有权、Fastify 插件、动态目录和 OPTIONS 方法处理已由 2026-12-11-fastify-native-routing-design.md 更新。本文件其余部分保留预览版基础架构约束。

**状态：** 设计基线已由用户确认；ReScript 源码映射以 PoC 结果作为首版验收门槛。

**目标：** 发布一个可在同一应用中运行 TypeScript、ReScript 和 Go API 路由的 PolyRoute 预览版，并为全部路由提供统一发现、冲突检查、构建描述、运行期分发和失败回退。

**确认约束：** 采用用户指定的十个 npm 包名；Go Handler 与 Go Gateway 同进程；TypeScript 与 ReScript 共用一个 Fastify Node Runtime；Go 更新允许短暂重启 Gateway；Node-only 更新不得重编译 Go Gateway。

## 1. 首版范围

首版交付一个项目、一份 Manifest 和一个公开 HTTP 入口。CLI 协调构建与子进程；Go Gateway 接收外部请求，在进程内调用 Go Handler，或通过本机受保护通道转发至 Node Runtime。Node Runtime 用 Fastify 执行 TypeScript 和 ReScript Handler。

路由构建失败时，继续服务上一个完整构建。Gateway 或 Node Runtime 不可用时，不把请求转交给其他语言的路由处理。首版不提供跨语言共享内存、跨运行时插件依赖、分布式 Runtime、无停机 Go 更新或通用动态模块加载。

## 2. 包职责

包名固定如下；它们是公开的发布边界，不表示首版必须为每个包实现完整生态能力。

| 包 | 首版职责 | 不负责 |
|---|---|---|
| `@nexusmc-cn/polyroute` | 用户入口；导出配置、启动与公共类型 API | 重复实现 CLI 或 Runtime |
| `@nexusmc-cn/polyroute-core` | Route Descriptor、运行期 Manifest 类型与校验、路径规范化、冲突判断、协议版本 | 扫描文件、启动进程 |
| `@nexusmc-cn/polyroute-cli` | `init`、`dev`、`build`、`start`；发现工具链、协调 staging、子进程与构建代次 | 实现语言编译器 |
| `@nexusmc-cn/polyroute-node` | 私有 Fastify Runtime、Node Handler 注册、Runtime readiness 和请求代理入口 | Go 路由或 Go 编译 |
| `@nexusmc-cn/polyroute-typescript` | TypeScript Handler / Request 类型和 TS 路由 adapter | 另起 TypeScript Runtime |
| `@nexusmc-cn/polyroute-rescript` | ReScript 外部绑定、Handler 约定和 ReScript 构建 adapter | 重新实现 ReScript 编译器 |
| `@nexusmc-cn/polyroute-go` | Go Gateway/Handler 注册源码模板、Go 源码映射与 Go 工具链编排 | 独立 Go Runtime 服务 |
| `@nexusmc-cn/polyroute-autoload` | 路由文件扫描、URL 路径生成、插件目录静态发现 | 拥有 Manifest 类型 |
| `@nexusmc-cn/polyroute-plugin` | Node/Fastify 插件契约、Node 作用域和依赖顺序 | 跨运行时 Mixin 或 Go 插件装载 |
| `@nexusmc-cn/polyroute-shared` | Gateway↔Node 的 JSON/HTTP 协议 schema、内部 Header 名称、health payload | 语言适配层 API |

依赖方向：`core` 与 `shared` 是底层契约；`autoload`、语言 adapter、`plugin` 实现上层行为；`node` 与 `go` 实现 Runtime；`cli` 负责将各部件组成一个应用；`polyroute` 作为用户入口。包之间只能向下依赖，`core` 不依赖任何 Runtime。

## 3. 进程和请求流

```text
CLI supervisor
  ├─ Go Gateway process (public listener, Go route registry)
  │    ├─ Go Handler: direct in-process invocation
  │    └─ Node Handler: private HTTP proxy
  └─ Node Runtime process (Fastify, TypeScript + ReScript handlers)
```

CLI 为 Node Runtime 绑定 loopback 地址和随机启动令牌；外部请求提供的内部路由、身份或构建 Header 必须被 Gateway 移除。内部端口不得监听公网接口。Node readiness 至少回报 `generationId` 与 `nodeArtifactId`。Gateway 只把目标运行时标记为 Node 的路由代理到该 Runtime。

CLI 另为 Gateway 配置独立的 loopback control listener 和随机控制令牌。`@nexusmc-cn/polyroute-shared` 定义 reload 消息：候选 `generationId`、Manifest 相对路径、`nodeArtifactId`、`goRegistryId`、候选 Node endpoint 和 Node token。Gateway 校验来源地址、控制令牌、Manifest schema、构建目录 containment、`goRegistryId` 和 Node readiness，再构建候选路由表并原子切换。成功响应返回实际启用的 `generationId` 与 Artifact ID；校验失败时旧路由表不变。Gateway 进程自行 health check 时使用启动参数提供的控制 listener 配置，不读取外部可伪造 Header。

Gateway 只匹配 Go route；若未命中 Go 有效 method/path，则删除外部伪造的 PolyRoute 内部 Header，注入 Node token 后把原始请求交给 Fastify。Fastify 自己选择 TypeScript、ReScript、应用和插件路由。Node 返回 404/405 或 Handler 错误后不回退到 Go。只有 Fastify 的 router miss marker 可让 Gateway 将 Go 可用 method 与 Fastify Allow 合并。

Go Handler 编译为 Gateway 二进制的一部分，通过生成的 Go 注册函数绑定 `handlerKey`。不会有独立 Go worker，也不会为单个请求启动子进程。Gateway 使用自己的监听器提供唯一公开端口。

## 4. 路由规则

Route Scanner 将 src/routes 下的源码文件转换为规范化路径。静态段及 [name] 单段动态目录映射到 Fastify :name；显式启用 routeParams 后兼容 Autoload 的 _name 目录。Go 路由仍只支持单段动态目录；插件 routes 可声明 Fastify 原生末尾 wildcard。Next.js 方括号 catch-all 目录不属于 PolyRoute 目录规范。

文件名不额外携带语言前缀，语言由扩展名/Adapter 判定。TypeScript 与 Go 使用目录中的 `route.ts` / `route.go`；ReScript 通过 PoC 验证的 `route.res` 投影识别。若重复 `route.res` 的投影失败，ReScript Adapter 只接受 `route_<UniqueModuleName>.res`；`UniqueModuleName` 在整个 ReScript project 内唯一且以大写字母开头，该文件所在目录仍单独决定 URL 路径。

路径与方法规则：

- 首版支持的方法为 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`；其它方法不能声明为路由导出。
- 动态参数名采用 ASCII 标识符：首字符为字母或下划线，后续为字母、数字或下划线；例如 `[id]`、`[user_id]`。空名、重复名及其它字符在构建时拒绝。
- 路径大小写敏感；查询字符串不参与匹配；尾斜线按不同路径处理。
- 静态段优先于单段动态参数；同一规范化路径结构与 HTTP Method 只能有一个 Handler。
- 参数名差异不改变路由结构，`/users/[id]` 与 `/users/[userId]` 对同一 Method 冲突。
- 未知路径返回 404；已知路径但 Method 不支持时返回 405 和准确的 `Allow` Header。
- `GET` 可用于 `HEAD`；显式 `HEAD` Handler 优先；`HEAD` 响应不包含 Body。
- 显式 `OPTIONS` Handler 优先；若路径存在 Go/Fastify route methods 且没有显式 OPTIONS 处理器，Gateway 自动返回 204 和合并后的 Allow；无匹配 route 仍返回 404，具体优先级由更新的 2026-12-11 路由规格定义。
- URL path segment 按 UTF-8 percent-decode 一次；query string 不参与路径匹配。非法百分号编码、编码 `/` 或 `\\`、解码后完整 `.` / `..` segment 返回 400；`%252F` 只解码一层，不能被第二次作为分隔符处理。
- 规范化后尾斜线仍有意义，例如 /users 与 /users/ 是不同路径；Gateway 的 Go matcher 和 Fastify 使用共同的 conformance fixtures，但 Node 请求只由 Fastify 选择 Route ID/params。

Go Gateway 只在 Go GET Handler 上实现 HEAD fallback：选中 Go GET 时用 suppressing ResponseWriter 丢弃响应 Body；显式 Go HEAD 优先。Node GET 的 HEAD 行为及 route 优先级由 Fastify 原生处理。两边保留外部 Method=HEAD。

Gateway 仅依据 Manifest 匹配 Go 路由；未命中时 Fastify 自己匹配 Node 路由。Core 构建检查禁止更具体或同等优先的 Node 路由被 Go pattern 遮蔽；Go 更具体 pattern 可以优先于 Node fallback。双方使用共同的 HTTP conformance fixtures 验证静态、参数、wildcard、HEAD、405/Allow 和 URL 编码行为。

## 5. 源码映射与构建契约

源码路径、URL 路径、稳定 Route ID、语言模块/包名、Handler key、构建产物和 Runtime 是不同字段，不用目录字符串隐式替代。

### 5.1 Route ID

Route ID 由项目命名空间、语言和规范化项目相对源码身份通过确定性 SHA-256 派生。产物中保留至少 64 bit 哈希；构建器检查截断后的 ID 冲突。扫描顺序、无关路由增加和 Handler 内容修改不改变 Route ID；源码移动会改变默认 ID，用户显式 ID 可保留身份。所有源路径先解析为项目内规范相对路径，拒绝穿越项目根目录的符号链接。Route ID 是运行期身份，不直接作为文件名或 Go Import Path 段。

### 5.2 ReScript

ReScript 的当前项目配置、模块依赖、相对 JS import、资源相对路径、实际产物后缀、source map 和增量缓存不通过复制单个 `.res` 文件来假定保留。模块名唯一映射仍为候选，不预先作为已验证实现。

实现首版适配器前，先运行独立 ReScript PoC：同一项目内有两个 `route.res`，二者各导入项目现有 ReScript 模块，并至少一个使用本机 JS 模块和资源。PoC 还需验证实际 emitted entry、缓存复用、仅改动一条路由时的增量行为和原始源码诊断。PoC 通过后，使用验证过的生成入口映射并原样采用项目 ReScript 配置；失败时，首版改为要求 `route_<UniqueModuleName>.res` 全局唯一，不做源码 import 重写，也不复制整个用户项目。

ReScript 路由默认以小写导出名 `get`、`post` 等表达 HTTP Method；Adapter 映射为运行时大写 Method。Manifest 保存编译器实际输出的相对 entry，不硬编码 `.js`、`.mjs` 或 CommonJS/ESM 格式。

### 5.3 Go

`.polyroute` 只保存 Manifest、cache、日志和版本构建目录。其点号开头的路径段不允许出现在 Go Import Path 中。Go 源码映射到所属应用 Go Module 内合法、非点号开头的目录，首选 `polyroute_generated/routes/<goPackageKey>`。`goPackageKey` 由完整 Route ID 通过 SHA-256 派生为 `route_<至少16个十六进制字符>`，并做冲突检查；用户显式 Route ID 从不直接拼入文件系统或 Import Path。相对 Import Path 由 `go list -m` 返回的真实 module path 与生成目录计算，不硬编码模块名。

Go Route 源文件所在目录视作一个完整 Package。映射保留该目录的非测试 `.go` 文件原文件名、Build Tags、`GOOS/GOARCH` 后缀和 `//go:embed` 所需的嵌套非 Go 资源；`_test.go` 不进生产二进制。其下级目录若有 `.go` 文件则是独立 Go Package，首版不自动重命名或扁平化；必须按原有效 Import Path 保留，不能由动态目录构造出非法路径时，构建器明确拒绝并指出来源。Go Gateway 模板、生成 Package 和生成注册代码都从应用 Module/Workspace 的实际构建上下文编译，不改写用户 `go.mod` 或 `go.work`。

生成 Package 的父目录按本路由所有本地 `internal` imports 的允许祖先路径计算；没有内部依赖时默认 Go Module 根。生成目录使用 `<allowedAncestor>/polyroute_generated/routes/<goPackageKey>`。构建器解析本地 import 并检查该约束；若不存在同时满足所有 `internal` 规则的合法位置，则报告涉及的路由文件、`internal` 路径和约束，停止构建。多 Module 项目按每条路由归属的最近 Module 构建；不能确认唯一归属时显式报错。构建器只编译指定 Gateway 目标，不把动态源目录误当作可导入 Package 扫描。

首版保证可移植的是同 Package 源文件、Go 内部 import、Build Tags 和 `embed` 资源；运行时依赖进程当前工作目录的任意相对文件读取不由映射自动改写。首版不支持 cgo：源文件使用 `import "C"` 时，构建器在 staging 写入前以路由源码位置和明确错误拒绝。纯 Go 路由在 CI 的 Windows、Linux 和 macOS 组合验证。

### 5.4 TypeScript

TypeScript 使用项目本身的 `tsc` 配置生成 JavaScript；首版不捆绑或替换项目自选 bundler。CLI 读取 `rootDir`、`outDir`、module format 和项目脚本，Descriptor 记录实际发出的 entry。若 CLI 无法把源码映射到编译 entry，则先报构建错误，不以猜测路径加载模块。

## 6. 构建期 Descriptor 与运行期 Manifest

Descriptor 是编译和路由扫描契约；Manifest 是某个完整构建代次的 Runtime 路由契约。两者不能用一个可选字段堆叠的接口混为一谈。

构建期 Descriptor 使用判别联合：

```ts
type RouteBuildDescriptor = RouteBase & (
  | { language: 'typescript' | 'rescript'; runtime: 'node'; entry: string; exportName: string }
  | { language: 'go'; runtime: 'go'; importPath: string; packageName: string; goPackageKey: string; handlerKey: string }
)
```

运行期 Manifest：

```ts
interface RouteManifest {
  manifestVersion: 1
  generationId: string
  gatewayArtifactId: string
  nodeArtifactId: string
  goRegistryId: string
  routes: RuntimeRoute[]
}
```

运行期的 Go Route 只保存 `handlerKey`，不保存一个假定可动态加载的 Go Package artifact path。`goRegistryId` 只标识编译进 Gateway 的 Handler Registry 及其 Go route 代码；`gatewayArtifactId` 标识 Gateway 完整二进制（包括 Gateway 模板、编译选项和 Go 工具链）。Go Gateway 启动和 reload 时必须分别比对自身的两个 ID 与 Manifest。Node readiness 返回的 `nodeArtifactId` 必须匹配 Manifest。Manifest 含 schema 版本；不兼容版本拒绝加载。

Artifact ID 由相应运行时的源码、编译配置、依赖锁文件摘要和工具链版本确定。Node-only 更新产生新 `generationId` / `nodeArtifactId`，复用原有 `goRegistryId`、`gatewayArtifactId` 和 Gateway 二进制。Go route 变化产生新的 `goRegistryId` 和 Gateway 二进制；Gateway 模板或 Go 工具链变化只需更新 `gatewayArtifactId`，无需谎报 Go route registry 已变化。

## 7. 构建与更新事务

构建目录按不可变 generation 保存：`.polyroute/builds/<generationId>/`；当前代次使用小型指针文件而不是平台相关的目录 symlink。项目路由文件扫描明确排除 `polyroute_generated` 与 `.polyroute`。

每次更新都先写候选 generation：扫描、冲突检查、构建受影响语言、组装 Manifest、校验 Handler/产物/Registry ID，再执行 Runtime readiness 检查。任何构建失败都不改 active generation。

Node-only 更新流程：CLI 启动候选 Node Runtime 并验证其 Artifact ID；Gateway 在受保护 control listener 收到 reload 后验证候选 Manifest 的 `goRegistryId` 与 `gatewayArtifactId`，确认新 Node endpoint readiness，构造候选公开路由表后原子替换内存状态。reload 确认返回后，CLI 原子写入 current 指针；指针写入失败时 Gateway reload 回原 generation，旧 Node Runtime 保持运行。指针成功后才排空旧 Node Runtime。Gateway 在 pointer 提交前重启时，Supervisor 仍持有旧 Node Runtime，并从旧 current pointer 启动旧 generation。流程不得触发 Go 编译。

Go 更新流程：先生成新 Gateway 二进制并在隔离检查模式完成配置、Manifest、`goRegistryId` 与 `gatewayArtifactId` 检查；原子写入候选 current 指针，再在正式端口上停止旧 Gateway 并启动新版本，这个切换允许短暂停服。新版本 readiness 成功后完成事务并排空旧 Node Runtime；失败时恢复旧指针、旧二进制和旧 Manifest，并重新启动旧版本。每一步写入明确的日志和 Build ID。跨平台指针替换及监听端口重启均通过 Windows、Linux、macOS 实验验证。

## 8. 生命周期、上下文与错误

Gateway 是公开健康检查端点的所有者：`/livez` 报告进程存活；`/readyz` 报告 Manifest 可用、Gateway 与 Go Registry Artifact ID 一致、Node Runtime 健康且 generation 匹配。Node 不可用时，Node 路由返回 503/502 并保留 Runtime 错误日志；Go 路由仍由 Go Handler 执行。任何错误都不转交其他语言的 Handler。

Gateway 为请求生成唯一 `requestId`，外部相同名称的内部 Header 不可信。有效的 `traceparent` 可传播，但身份对象首版不统一。请求 deadline、客户端取消和最大请求体通过 Gateway→Node 传递；Go Handler 使用 `Request.Context()`。首版使用普通 HTTP 流和背压，暂不承诺 WebSocket、HTTP 全双工、Range、trailer 或跨语言通用 RPC。

## 9. 插件边界

Node 插件以原生 Fastify plugin 签名通过 fastify.register 加载，保留 Fastify 顺序、scope、decorators、hooks 和依赖机制。新增公开 routes 必须静态声明在 Manifest，Runtime 通过 onRoute 对账。配置声明的 include 文件和目录被复制到不可变 Node generation，支持 @fastify/autoload 和 @fastify/static 的目录/资源输入与 rollback。插件兼容受其 Fastify/Node/peer dependency 前提约束。Go Middleware 维持原生 net/http Handler 包装。

## 10. 质量门槛

首版发布前至少验证：

1. 一个示例应用同时处理 TypeScript、ReScript、Go 路由，并由同一公开端口返回正确结果。
2. 静态/动态冲突、静态优先级、参数、GET/HEAD/OPTIONS/405/404、`Allow`、尾斜线及编码路径在 Gateway 与 Fastify 的匹配结果一致。
3. Go 动态目录被映射为合法 Module Import Path；安全 goPackageKey、同目录 helper、embed、构建约束、go.work 和受支持 internal 导入通过 fixture。
4. ReScript PoC 按第 5.2 节标准通过，或首版文档和扫描器强制唯一 ReScript route module 名。
5. Node-only 更新不调用 Go 编译器；Go 更新执行新 Gateway 构建和短暂重启；两类失败都保持 last-good generation。
6. npm tarball 安装与 CLI 诊断能说明 Node/Go/ReScript 工具链的缺失或版本不符；CI 覆盖受支持的 Windows、Linux 和 macOS 组合。

## 11. Skills 和开发流程

开发阶段继续使用已安装的流程技能，不新增重复的通用 Skill：

- 代码实现按 `test-driven-development` 先写失败测试，再实现最小行为。
- 独立实现任务按 `subagent-driven-development` 逐项实现并审查。
- 完成前按 `verification-before-completion` 运行完整验证。
- 开始隔离实现时按 `using-git-worktrees` 建工作区。

### 规格自检

- 范围包含同一应用内三语言和唯一公开 Gateway。
- Go 同进程模型与短暂停服重启一致；没有独立 Go Runtime 切换。
- `.polyroute` 不再出现在 Go Import Path 中。
- Descriptor/Manifest、Artifact ID 和 Node-only 更新行为之间无互相冲突。
- ReScript 不可验证的行为是明确 PoC 门槛，不被写成已支持事实。
- 十个 npm 包名均逐字采用用户提供的 scope 与名称。

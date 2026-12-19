# PolyRoute

面向 TypeScript、ReScript 和 Go 的原生 API 路由框架。文件路由与代码注册可以在同一应用中混用，共用一份运行期 Manifest 和一个公开 HTTP 入口。

> 当前仓库版本：`0.3.0`，不带预发布后缀。本轮统一版本、README 与教程，运行时能力沿用现有实现；npm 发布与发行 tag 尚未执行。原生 TLS 尚未提供，HTTPS 继续由前置代理终止。详见 [0.3.0 版本说明](docs/releases/0.3.0.md)与[验证范围](#验证与范围)。

`0.3.0` 收敛三语言路由、原生 [cgo 构建](docs/cgo.md)、[稳定入口与同代次恢复](docs/runtime.md)、可信代理和 [Bridge v3 双向流与反向调用](docs/bridge.md)。此前预览版本的实现与验收历史保留在[开发进度](docs/progress.md)，早期 [43 项能力盘点](docs/superpowers/specs/2026-12-13-release-milestones-design.md)仍按原始基线阅读。

## 文档导航

| 目标 | 文档 |
| --- | --- |
| 跑通示例、创建应用 | [快速开始](docs/quickstart.md) |
| 查看全部教程与版本记录 | [文档目录](docs/index.md) |
| 配置服务、部署 HTTPS 前置代理 | [部署指南](docs/deployment.md) |
| 从预览版本升级、安排维护与回退 | [升级指南](docs/upgrade.md) |
| 了解版本范围与未执行的验证 | [0.3.0 版本说明](docs/releases/0.3.0.md) |

## 工作方式

```text
PolyRoute CLI / Supervisor
  ├─ Stable Go Ingress：唯一公开监听端口，按健康候选切换目标
  └─ 应用代次（更新时新旧可以同时存在）
       ├─ 私有 Go Gateway：原生匹配并执行编译的 Go Handler
       │    └─ 未命中 Go 的请求经回环通道交给 Node
       └─ Fastify Node Runtime：原生选择 TypeScript、ReScript 和插件路由
```

TypeScript、ReScript 和 Fastify 社区插件都在 Fastify 中运行，使用原生 request/reply、hooks、decorators 和 encapsulation；Go 使用原生 net/http。Gateway 只负责选择并执行 Go 路由，其余请求由 Fastify 自己匹配，Node 404 不会回退到 Go。

## 环境要求

- Node.js 24 或更高版本。
- Go 1.26 或更高版本，且 `go` 已加入 PATH。Gateway 本身也使用 Go，仅有 Node 路由的应用同样需要 Go 构建环境。
- pnpm 11.25.0，仓库通过 `packageManager` 固定版本。
- 使用 TypeScript 或 ReScript 的应用需安装项目本地编译器。仓库当前锁定 TypeScript 7.0.2、ReScript 12.3.1。

## 从源码启动示例

```sh
git clone https://github.com/NexusMC-CN/polyroute.git
cd polyroute
pnpm install --frozen-lockfile
pnpm -r build

cd fixtures/polyglot-app
node ../../packages/cli/dist/cli.js dev
```

上述命令是使用说明；当前验证状态见下文。示例默认监听 `127.0.0.1:3000`：

| 请求 | Handler |
| --- | --- |
| `GET /profiles/me` | TypeScript 静态路由 |
| `GET /users/42` | Go 动态路由，`id = 42` |
| `GET /catalog` | ReScript 路由 |
| `GET /go-health` | Go 健康示例路由 |
| `GET /livez` | Gateway 存活检查 |
| `GET /readyz` | Gateway 与所需 Node Runtime 就绪检查 |

启动后 stdout 输出一行 JSON，包含实际公开地址、进程 ID 和构建代次标识；诊断写入 stderr。`--port 0` 可请求系统分配可用端口。

## CLI

在应用根目录执行 CLI。源码开发时，可用上方示例中的 `node <仓库路径>/packages/cli/dist/cli.js` 代替 `polyroute`。

```sh
polyroute init
polyroute go get github.com/google/uuid@v1.6.0
polyroute build
polyroute routes
polyroute routes --json
polyroute start --host 127.0.0.1 --port 3000
polyroute dev --port 3000
polyroute rollback
polyroute rollback <generationId>
```

| 命令 | 行为 |
| --- | --- |
| `init` | 生成三语言示例、本地编译器依赖和 dev/build/start/rollback 脚本；不覆盖已有文件，不自动安装依赖 |
| `go get <module[@version]...>` | 在配置的 Go 模块中显式安装原生依赖，不转发任意标志或本地路径 |
| `build` | 编译并校验候选代次，成功后更新当前代次指针 |
| `routes [--json]` | 查看当前已构建代次的路由表，包含方法、URL、语言、定义方式及来源；尚无构建时提示先执行 build |
| `start` | 启动当前已构建代次；没有构建时尝试构建 |
| `dev` | 轮询输入变化，构建成功后切换代次；失败时保留上一成功代次 |
| `rollback [generationId]` | 恢复指定的不可变代次；省略 ID 时选择记录的上一代次 |

运行中的 `start` / `dev` 通过单独的本机 Supervisor 控制通道应用回滚。回滚恢复不可变代码代次，不恢复数据库、业务内存或被替换的 npm 依赖；跨框架版本升级另见[升级指南](docs/upgrade.md)。验证状态见“当前边界与验证状态”。

## 配置

项目根目录可放置一份 `polyroute.config.ts`，也可使用 `.js`、`.mjs` 或 `.json`；同时存在多份配置会报错。省略配置时默认扫描 `src/routes`，不需要为每条文件路由再写配置文件。

公开入口默认提供 HTTP/1.1。HTTPS 证书和外部 HTTP/2、HTTP/3 交给 Nginx/Caddy 等前置代理；PolyRoute 不保存证书或私钥。需要接收代理传来的真实 IP / HTTPS scheme 时，显式配置 `ingress: { trustedProxies: ['127.0.0.1/32', '::1/128'] }`，地址必须是代理实际连接 PolyRoute 的源地址。默认名单为空，不信任任何公网转发头；完整部署示例见[运行与可信代理](docs/runtime.md)。

```ts
export default {
  namespace: 'my-app',
  host: '127.0.0.1',
  port: 3000,
  tsconfig: 'tsconfig.json',
  rescriptConfig: 'rescript.json',
  goModuleDir: '.',
  routing: {
    filesystem: {
      directory: 'src/routes',
      prefix: '',
      exclude: [],
      routeParams: false,
    },
    go: [],
  },
  plugins: [],
  gateway: { maxRequestBodyBytes: 1048576, requestTimeoutMs: 30000 },
}
```


应用注册模块按 Fastify 原生顺序执行；下列片段放入全局配置的 plugins 字段：

    plugins: [
      {
        name: 'application',
        module: './app.mjs',
      },
    ]

includes 将插件 options 中的文件或目录路径绑定到不可变构建代次，并进入开发模式的变更跟踪。插件的 routes 可省略，由私有构建发现实际注册结果；显式 routes 用于指定稳定 ID 和断言接口存在，不重复定义 handler。应用自己创建 Fastify 实例时，可从 @nexusmc-cn/polyroute 导入 polyroute 并用已构建代次的 manifestPath 调用 app.register(polyroute, options)。嵌入模式不要求 Gateway token，也不创建监听器；宿主应用控制 listen、数据库初始化和 onClose，PolyRoute handlers 继承宿主 decorators/hooks，并继续使用 Fastify 插件 scope。

`namespace` 缺省时使用应用 `package.json` 的名称，再缺省为 `app`。路径配置相对于项目根目录，不能越出项目。TypeScript 配置文件通过 Node 加载，配置自身应使用可直接擦除的类型语法；业务 TypeScript 路由仍由应用自己的 `tsc` 编译。

| 路由配置 | 默认值 | 作用 |
| --- | --- | --- |
| `routing.filesystem` | 默认扫描对象 | 设为 `false` 关闭文件扫描，或使用对象配置扫描规则 |
| `routing.filesystem.directory` | `src/routes` | 项目内的路由扫描目录 |
| `routing.filesystem.prefix` | 空字符串 | 只追加到文件路由的静态 URL 前缀，不带结尾斜杠 |
| `routing.filesystem.exclude` | `[]` | 排除目录名或项目相对路径，按完整名称匹配，不使用 glob |
| `routing.filesystem.routeParams` | `false` | 启用后将 `_id` 目录映射为 `:id`；`[id]` 仍可直接使用 |
| `routing.go` | `[]` | Go 代码注册入口，每项指定 Go import path 和导出函数名 |
| `plugins` | `[]` | 按顺序加载原生 Fastify 插件，插件内部可注册 Node 路由 |
| `nodeSnapshot.exclude` | `[]` | 项目相对 glob，排除不随代码代次回滚的可变目录或文件 |

例如 prefix 为 /api 时，扫描根目录的路由对应 /api，users/[id]/route.go 对应 /api/users/:id。代码注册的 URL 不会追加这个前缀。旧配置 routesDir 和 routeParams 继续兼容；与新配置的同义字段同时出现但值不一致时会报错。关闭文件扫描时请移除这两个旧字段。

## 路由约定

### 文件路由与代码注册共存

两种入口共用一份路由清单及冲突检查。Go 路由在 Gateway 内直接调用标准 handler，TS/ReScript 路由和原生插件由 Fastify 执行；内部 Go Bridge 不自动成为公网路由。

| 项目模式 | 文件路由 | 代码注册 |
| --- | --- | --- |
| 纯文件路由 | 使用默认配置或配置 routing.filesystem | 省略 routing.go 和 plugins |
| 纯代码注册 | 设置 routing.filesystem: false，无需空目录 | 使用 routing.go 和／或原生 Fastify 插件 |
| 混合模式 | 保持文件扫描启用 | 同时配置 Go 注册入口或 Fastify 插件 |

全局配置仍只有一份，不需要给每条文件路由再配 JSON：

~~~ts
import { defineConfig } from '@nexusmc-cn/polyroute'

export default defineConfig({
  routing: {
    filesystem: {
      directory: 'src/routes',
      prefix: '/api',
      routeParams: true,
      exclude: ['src/routes/private'],
    },
    go: [{
      package: 'example.com/my-app/internal/api',
      function: 'RegisterRoutes',
    }],
  },
  plugins: [{ name: 'app', module: './app.mjs' }],
})
~~~

TypeScript 与 ReScript 文件路由可以自由命名，通过 HTTP 方法导出识别；Go 文件入口使用 route.go。旧 route.ts 和 route_<UniqueModuleName>.res 继续兼容。可在同一业务目录按方法分文件，但相同方法与路径结构不能重复，参数改名也不能规避冲突；跨 Go/Node 路径交集遵循下文的所有权规则。

### Go 代码注册

上述 package 配置对应应用的 Go import path。例如 go.mod 的 module 为 example.com/my-app 时，在 internal/api/register.go 中定义注册入口。可用应用自己命名的结构接口，无需额外 Go SDK：

~~~go
package api

import "net/http"

type Registrar interface {
    Handle(method, path string, handler http.Handler)
}

func RegisterRoutes(r Registrar) {
    r.Handle("GET", "/catalog/:id", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
        _, _ = w.Write([]byte(req.PathValue("id")))
    }))
    r.Handle("POST", "/catalog", http.HandlerFunc(CreateCatalog))
}

func CreateCatalog(w http.ResponseWriter, req *http.Request) {
    w.WriteHeader(http.StatusCreated)
}
~~~

Go 代码注册路径是完整 URL，不追加文件扫描的 prefix。handler 可用闭包或标准 middleware 包装。包使用现有 go.mod/go.work，不为每条路由新建 module；多 module 项目通过 goModuleDir 选择 Gateway 的构建上下文。internal 可见性、build tags、embed 及依赖检查沿用 Go 工具链与现有构建约束。

同一个可导入 Go package 可以同时包含 route.go 和注册入口，两种绑定共享原始 package 的全局状态。Go 代码注册的 Route ID 由 Core 按命名空间、注册来源和 URL 派生，不依赖注册先后顺序。注册入口只接受一个 Registrar 参数且没有返回值。

注册函数应同步、确定地声明路由：构建收集、候选验证和正式启动都可能执行它，因此注册阶段不依赖仅执行一次的外部副作用。Go 初始化失败、nil handler、重复/非法方法或路径、启动目录与冻结结果不同，均阻止候选发布。第一版限制单次构建最多 4096 条代码注册 Go 路由；注册过程有执行超时。不支持 Go wildcard 或启动后增删公网路由。

### Fastify 代码注册

Node 侧继续使用原生 Fastify app.get/app.route/app.register。例如在项目根目录创建与上述 plugins 配置对应的 app.mjs：

~~~js
export default async function app(fastify) {
  fastify.get('/status', async () => ({ ok: true }))
}
~~~

无需在配置中逐条重复 URL：构建过程会发现实际路由，并与文件路由、Go 路由统一校验。ReScript 也可由应用通过相应外部绑定输出 Fastify 插件模块。Schema／Hook 仍由各运行时执行，不会因清单统一自动跨语言执行。插件模块需可由 Node 加载，应用应先完成所需的编译步骤。

### 纯代码注册配置

仅使用上面的 Go 注册入口和 app.mjs 时，可关闭文件扫描：

~~~ts
export default {
  routing: {
    filesystem: false,
    go: [{
      package: 'example.com/my-app/internal/api',
      function: 'RegisterRoutes',
    }],
  },
  plugins: [{ name: 'app', module: './app.mjs' }],
}
~~~

不使用的注册入口可以省略。Node-only 应用仍需要 Go 工具链和有效的 Gateway module，因为公网入口由 Go Gateway 提供。

### 查看路由与开发更新

~~~sh
polyroute build
polyroute routes
polyroute routes --json
polyroute dev
~~~

routes 查看 current 指针所选的已构建代次，显示方法、URL、语言、filesystem／programmatic 定义方式及来源；不代表尚未构建的源码。尚无构建时会提示先 build。日常开发使用 dev；build 后可用 start 启动已构建代次。Node-only 更新复用 Gateway；Go 注册或依赖修改重建 Gateway；候选失败继续服务旧代次，rollback 恢复被冻结的路由与二进制。

### 文件路由约定

路由扫描只遍历 routing.filesystem.directory（兼容旧 routesDir）。在该目录内，.ts 文件导出大写 GET/POST 等方法、.res 文件公开绑定小写 get/post 等方法时识别为路由；没有方法的 helper 和 .d.ts 声明文件跳过，扫描不会执行源码。普通命名的路由允许辅助导出，注释、字符串、嵌套、@private 绑定以及被相邻 .resi 接口隐藏的方法不会成为 Handler。旧 route.ts 与 route_*.res 保留严格的导出诊断。业务辅助模块若也导出 HTTP 方法，请放到路由目录外或通过 exclude 排除。树外 symlink 和无关 ReScript 文件不影响发现；树内 symlink 仍拒绝。ReScript 模块唯一性由真实编译项目验证；路由排除规则不替代编译器配置。

```text
src/routes/
  profiles/me/Profile.ts
  users/[id]/route.go
  catalog/Catalog.res
```

在空前缀配置下，上述文件分别对应 /profiles/me、/users/:id、/catalog。目录决定 URL，文件类型决定语言。文件路由的默认 Route ID 由命名空间、语言和项目相对源码身份派生，修改函数体不会改变该身份。

- 支持静态路径和单段 [name] 参数；routeParams: true 时也接受 Autoload 风格的 _name 目录。Go 文件路由还支持末尾 [...name] 命名 catch-all，捕获一个或多个非空路径段。
- 首版方法为 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`。
- 同一方法的同形路径冲突会在构建时拒绝，参数名称不同不能绕过冲突。
- Fastify 自己处理 Node 路由的静态、参数和 wildcard 优先级；Go 更具体时由 Gateway 执行。跨 Runtime 的 Node 更具体/同等优先冲突会在构建时拒绝。
- Gateway 未匹配 Go 时把请求交给 Fastify；Fastify 的真实 router miss 返回 404/405，必要时与 Go 的 Allow 合并。应用 Handler 返回的 404/405 原样保留。
- GET 提供 HEAD 回退，显式 HEAD 优先且响应不含正文。路径存在有效 Go/Fastify methods 但没有显式 OPTIONS handler 时，由 Gateway 自动返回 204 和合并后的 Allow；显式 OPTIONS 响应优先，无路由仍为 404。
- URL 参数只解码一次；非法编码、编码分隔符和点段被拒绝。

跨语言混用时，例如 Go GET /users/:id 与 Node GET /users/me 会被拒绝；Go GET /users/:id 与 Node GET /* 可共存，Node 作为宽泛 fallback。相同路径的不同方法可分别交给不同运行时。所有冲突都在候选发布前报告，不按文件／代码来源或注册顺序覆盖。

### TypeScript 文件路由

例如在 src/routes/profiles/[id]/Read.ts 中以大写方法名导出 Handler，使用原生 Fastify request/reply。文件名不进入 URL，同目录另一个文件可以导出 POST：

```ts
import type { Handler } from '@nexusmc-cn/polyroute-typescript'

export const GET: Handler<{ Params: { id: string } }> = async (request, reply) => {
  return reply.send({ id: request.params.id })
}
```

### ReScript 文件路由

路由保留在原目录，可以命名为 `Catalog.res`、`Users.res` 等合法 ReScript 文件名，无需 `route_` 前缀。URL 仍由目录决定。当前无 namespace 项目要求实际完整模块名唯一：单个 `route.res` 可以使用，不同目录重复的 `route.res` 仍会冲突；`route_Users.res` 与 `Users.res` 是不同模块，可以共存。方法名使用小写：

```rescript
type reply
@send external send: (reply, string) => unit = "send"

let get = (_request, reply) => reply->send("Hello from ReScript")
```

包内提供 `bindings/PolyRoute.res` 作为原生 Fastify request / reply 的绑定源码，接入时需将其纳入应用的 ReScript 编译源。当前构建约定为根目录 `rescript.json`、无 namespace、单一 `esmodule` 且 `in-source: true` 的输出。实际 JS 后缀通过编译器发现，不固定为 `.js`。

### Go 文件路由

`route.go` 使用原生 `net/http` 方法签名：

```go
package users

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
    _, _ = w.Write([]byte(r.PathValue("id")))
}
```

路由目录视作完整 Go package。生成器保留同目录 helper、构建标签、平台文件后缀、C/头文件和 embed 资源，并检查 `internal` 导入范围。`[id]` 不会进入 Go import path；生成源码位于所属 module 的合法 `polyroute_generated/` 后代。框架不改写用户的 `go.mod` / `go.work`；cgo 使用 Go 原生环境和编译器，详见 [cgo 边界](docs/cgo.md)。

多级路径使用末尾的 `[...path]` 目录，例如 `src/routes/files/[...path]/route.go`：

```go
package files

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
    _, _ = w.Write([]byte(r.PathValue("path")))
}
```

`GET /files/a/b/c` 返回 `a/b/c`，清单中的规范路径为 `/files/*`。可以组合单段参数，例如 `users/[id]/[...path]`，分别通过 PathValue("id") 和 PathValue("path") 取值。静态段优先于单段参数，单段参数优先于 catch-all；相同方法的同形 catch-all 不允许改名绕过冲突。

catch-all 必须是最后一段、参数名不能重复，且至少匹配一个非空段；`/files`、`/files/`、重复斜杠和末尾空段不匹配。各段只解码一次，编码的路径分隔符和点段仍拒绝。Go catch-all 不能遮蔽更具体的 Node 路由，这类跨运行时冲突在构建阶段报告。当前仅为 Go 文件路由开放；Go 代码注册和 Node 文件目录仍不接受 catch-all，Node 插件可继续声明原生 wildcard。

### Go Gateway middleware

需要让同一策略同时作用于 Go 与 Fastify 请求时，在配置中按顺序声明普通 Go middleware：

~~~ts
export default {
  gateway: {
    middleware: [
      { package: 'example.com/shop/internal/policy', function: 'AddHeader' },
    ],
  },
}
~~~

对应 Go package 使用标准 net/http，不需要额外 SDK：

~~~go
package policy

import "net/http"

func AddHeader(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        w.Header().Set("X-App", "shop")
        next.ServeHTTP(w, r)
    })
}
~~~

第一个 middleware 最外层，请求按配置顺序进入，响应按相反顺序返回。middleware 可以认证、设置 headers/cookies、重定向或直接返回响应；调用 next 后才按最终 method/path 选择 Go handler 或转交 Fastify。/livez、/readyz 和内部控制通道不进入应用 middleware。

应用内 path rewrite 使用普通 request URL；保留 query、host、body 和当前 Context，例如在调用 next 前克隆 request 并更新路径：

~~~go
rewritten := r.Clone(r.Context())
rewritten.URL.Path = "/new"
rewritten.URL.RawPath = ""
rewritten.RequestURI = rewritten.URL.RequestURI()
next.ServeHTTP(w, rewritten)
~~~

Gateway 对原始与最终路径均执行校验，拒绝跨主机、query 改写、坏编码、编码分隔符、点段和探针/控制保留路径。middleware 可以明确改变 HTTP method，之后重新匹配路由。添加 Context values 时必须以当前 Context 为父级；读取 body 后继续分发时应恢复未消费内容。请求体上限、deadline 和客户端取消继续生效。

middleware 的 package、导出函数及顺序、实际 Go 依赖、embed 资源和 module/workspace 元数据进入 Gateway 构建身份。Go 编译器校验函数签名；构建保留 Go 自动选择或显式配置的 vendor 模式，其余情况使用 readonly，框架不改写 go.mod/go.work。内部包需要兼容 goModuleDir 所选模块；不能跨入另一个模块的 internal 根生成代码。middleware 修改重建 Gateway，失败时保留上一代，rollback 使用已编译的旧策略；Node-only 修改仍复用 Gateway。公网响应中的 x-polyroute-* headers/trailers 会被过滤。

### Go 私有数据桥

Go Bridge 使用本机 IPC：Windows 使用 Named Pipe，Linux/macOS 使用 UDS。保留 v2 unary JSON/bytes，受管理运行时另协商 v3 双向流与 Go→Node 回调。TypeScript、ReScript 与 Fastify 插件共用 Node 客户端；私有 operation 编译进 Gateway，不进入公网路由表。实际平台验收范围见 [Bridge 使用与迁移](docs/bridge.md)。

TS、ReScript 和本地 Fastify 插件可以调用编译进 Gateway 的 Go 业务函数：

    export default {
      gateway: {
        bridge: {
          operations: [{
            operation: 'pricing.quote', mode: 'json',
            package: 'example.com/shop/internal/pricing', function: 'Quote',
          }],
        },
      },
    }

Go 导出函数签名为 `func Quote(context.Context, []byte) ([]byte, error)`；应用使用 encoding/json 或自己的 Protobuf 库编解码。公开 Go handler 继续使用 net/http，需要同时对外提供 API 时另写 HTTP adapter。operations 与 register 均为空，或未配置 bridge 时，不创建业务 Bridge listener。

Node Runtime 在用户插件注册前提供原生 Fastify decorator：

    import type { Handler } from '@nexusmc-cn/polyroute'

    export const POST: Handler = async (request) => {
      const bridge = request.server.polyrouteGo
      if (!bridge) throw new Error('Go bridge is not configured')
      return bridge.callJson('pricing.quote', { sku: 'A1', quantity: 2 }, {
        timeoutMs: 1000,
      })
    }

握手成功后才注册用户插件并报告 Node ready，因此插件初始化和 onReady 中也能调用 `app.polyrouteGo.callJson(...)`。bytes operation 使用 `callBytes(name, Uint8Array, options)`。每次调用可传 AbortSignal，默认超时 5 秒，单次上限 30 秒；编码后 JSON 或 bytes 的单向 payload 上限均为 1 MiB。取消是协作式的，不保证业务未执行，不自动重试或重放。GoBridgeError.kind 区分 input、business、timeout、cancelled、overload、unavailable、protocol。

ReScript 项目把发行包 bindings/PolyRoute.res 和 bindings/PolyRouteGo.res 纳入 sources，使用 request->PolyRouteGo.server->PolyRouteGo.client 取得可选客户端；PolyRouteGo.callJson/callBytes 绑定同一个 Node 客户端。大整数使用十进制字符串，时间使用带时区的 RFC 3339 字符串；客户端拒绝 bigint、Date、非有限数、不安全整数和其他会被 JSON 静默丢失的值。

本机 IPC 使用独立于 control 和 Node 代理的随机凭证。凭证通过进程私有启动通道提供，不进入 Manifest、产物或日志。operation 不穿过公网 middleware，自己的认证、容量与 deadline 独立生效；Go 函数应响应 context 取消。

启动和 Go 更新先准备私有 Gateway，再初始化 Node，全部验证成功后才激活公网。Node-only 更新复用兼容 Gateway，不要求两个进程的 generationId 相同。桥配置、Go 依赖、embed 和生成代码改变 gatewayArtifactId，不混入公网 goRegistryId。失败更新保留旧代次；同 artifact 崩溃恢复重新认证新实例，稳定 facade 在认证成功后替换连接。

旧 `gateway.bridge.routes`、Bridge 级 body/timeout 设置及 `request({method,path,json})` 必须迁移，不自动映射或降级 HTTP。完整 Go/TS/ReScript 示例、容量与错误语义见 [Bridge 使用与迁移](docs/bridge.md)。阶段 A/B 的历史数据保留在 [PoC 结果](docs/superpowers/specs/2026-12-12-go-bridge-ipc-poc-results.md)及[生产模块结果](docs/superpowers/specs/2026-12-12-go-bridge-ipc-production-results.md)。

### WebSocket、SSE 与 Go 依赖

公开 WebSocket 和 SSE 共用 Gateway 端口，Node 使用原生 Fastify 插件/handler，Go 使用原生 net/http 与应用选择的 WebSocket 库。流保持在进入时的代次，客户端断开传递到上游；更新或停止会按关闭预算终止旧流，客户端自行重连。示例和生命周期见[公开流式路由](docs/streaming.md)。

私有 Go Bridge 保留 v2 unary JSON/bytes，并在托管运行时协商 v3 双向 bytes stream 和 Go→Node 回调。Go 文件路由可通过应用自有 helper 使用请求绑定的 Node session；Node-only 切换不重建 Go，旧调用不会移交或重放。配置、注册接口、ReScript bindings 与固定流额度见 [Go Bridge](docs/bridge.md)。

在应用根目录执行 `polyroute go get github.com/google/uuid@v1.6.0`，即可把原生 Go 依赖安装到配置的 goModuleDir 并由 Go 路由正常导入。只有显式安装会更新模块元数据，build/dev/start 继续只读；workspace/vendor 说明见[安装 Go 依赖](docs/dependencies.md)。

## 构建与运行文件

- 构建期 Descriptor 与运行期 Manifest 分开，Go 运行条目只通过编译进 Gateway 的 `handlerKey` 查找。
- `generationId`、`nodeArtifactId`、`goRegistryId`、`gatewayArtifactId` 分别追踪整个代次、Node 产物、Go 路由注册和完整 Gateway 构建。
- Node-only 更新复用应用 Go Gateway 和稳定入口；Go 变化先启动新的私有应用代次，再切换入口的新请求并排空旧代。旧 `0.1.0-preview.1` 架构的代次仍使用原有重启流程。
- `.polyroute/builds/<generationId>/` 保存不可变构建，`.polyroute/current.json` 记录当前代次。不要提交运行令牌、指针或本机构建产物。
- 内部监听仅使用回环地址，Node 代理、Gateway 控制和 Supervisor 控制使用不同的随机令牌。

开发模式将 TypeScript / ReScript 编译器报告的实际输出与输入、相对 JS 依赖及资源路径写入代次元数据。手写 `.js`、`.mjs`、`.cjs` 会参与变更指纹；只有编译器实际生成的文件被排除，避免输出反过来触发更新。已记录依赖的删除与恢复同样参与指纹。

新指针在 `.polyroute/current.json` 中一起保存 `generationId` 和 `previousGenerationId`，通过一次原子替换提交；首次发布的上一代次为 `null`。旧版独立的 `previous.json` 仅在读取旧格式时兼容使用。Go 切换失败会恢复完整指针快照，失败候选不会成为上一成功代次。

组合更新中 Node 编译失败、Go 单独发布成功时，stdout 仍输出实际的新代次，stderr 保留编译诊断。失败更新恢复旧代次但更换 Gateway 进程时，也会输出新的进程信息；成功提交后清理旧 Node 失败只报告诊断。

## 包结构

| 包 | 职责 |
| --- | --- |
| `@nexusmc-cn/polyroute` | 用户入口、配置及 CLI facade |
| `@nexusmc-cn/polyroute-core` | 路由规则、身份、Descriptor 与 Manifest |
| `@nexusmc-cn/polyroute-cli` | 命令、构建代次、更新和子进程管理 |
| `@nexusmc-cn/polyroute-node` | Fastify Node Runtime 与可嵌入的 polyroute 插件 |
| `@nexusmc-cn/polyroute-typescript` | TypeScript 类型与编译适配器 |
| `@nexusmc-cn/polyroute-rescript` | ReScript bindings 与编译适配器 |
| `@nexusmc-cn/polyroute-go` | Go package 映射、Gateway 模板及构建器 |
| `@nexusmc-cn/polyroute-autoload` | 三语言路由发现与构建入口关联 |
| `@nexusmc-cn/polyroute-plugin` | Fastify 原生插件类型、配置验证和模块加载 |
| `@nexusmc-cn/polyroute-shared` | 内部 HTTP Header、readiness 和 reload 协议 |

## 当前边界与验证状态

### 构建管线

Go 包始终位于所属 module 和 internal imports 允许的位置，每次构建使用独立的 polyroute_generated/staging/build_<随机标识> namespace。成功或失败只清理当前构建的 namespace；强制结束留下的目录不阻塞下次构建，也不会被另一个构建自动删除。不改写用户 go.mod / go.work。

Node 构建默认把完整项目文件树保存到不可变代次的 node/project/，保留相对目录、空目录、package metadata、原生 .node、.wasm 及任意后缀资源，不靠静态分析猜测运行时会使用哪些文件。计算出的 import/require、createRequire 和基于 import.meta.url／__dirname 的文件访问使用冻结的项目布局；不改写第三方模块。默认跳过 .git、.polyroute、node_modules、coverage、ReScript 内部缓存和 Go 生成目录；本地链接只允许指向项目内且无目录环的目标，复制目标文件内容。npm 依赖仍由应用真实 lockfile/node_modules 提供。

process.cwd() 保持为应用根目录，普通 Node fs、网络和子进程 API 可直接使用。日志、上传目录和运行期数据库等可变文件用 nodeSnapshot.exclude 明确排除，并通过应用根目录或绝对路径访问；例如 nodeSnapshot: { exclude: ["data", "uploads", "logs", "**/*.log"] }。冻结资源增删改触发 Node 更新并可回滚；Go 编译输入仍由 Gateway 指纹管理，Go-only 更新复用已有 Node 快照。includes 继续用于给插件选项传入显式冻结资源路径，部署说明见[安装依赖](docs/dependencies.md)。

gateway.maxRequestBodyBytes 范围为 1..2147483647 字节，gateway.requestTimeoutMs 范围为 1..3600000 毫秒，默认分别为 1 MiB 和 30 秒。非法值在构建写入前拒绝；修改上限改变 Gateway artifact identity，Node-only 更新仍复用 Gateway。deadline 传给 Go request context 和 Node proxy；Go handler 应响应 request.Context()。内部 control listener 的限制保持独立。

### 验证与范围

`0.3.0` 本轮只调整发行元数据和文档，并按要求同步两处版本断言；未重新运行测试、构建、类型检查、打包或安装验证。以下是既有实现阶段的历史证据，不代表本次版本变更的新验收：

| 冻结范围 | 历史结果与证据 |
| --- | --- |
| Bridge v3，`f369fc4` | Windows：108 个测试文件、909 项通过、6 项条件跳过；构建、类型、263 个代码文件的结构检查、十包打包及仓库外安装通过，详见 [Bridge v3 记录](docs/superpowers/specs/2026-12-15-bridge-v3-results.md) |
| 同代次恢复与可信代理，`5c44b4b` | Windows：98 个文件、851 项通过、6 项条件跳过；后续取消边界另有定向复验，详见[恢复与代理记录](docs/superpowers/specs/2026-12-15-recovery-proxy-results.md) |
| 更早的路由与安装基线，`653aaec` | 三平台 CI、三语言及 Go 原生注册等历史验收见[开发进度](docs/progress.md)，不能替代后续实现的跨平台验证 |

远端 CI 以实际提交的 [Actions 结果](https://github.com/NexusMC-CN/polyroute/actions)为准。本轮不查询或宣称 CI 通过，也不执行 npm 发布。使用无预发布后缀的版本号，不扩大既有运行时、平台和兼容性保证。

CI 在 push、pull_request 和手动触发时执行目录规范、构建、类型、测试、包内容与独立安装检查。当前边界包括：

- Go 文件路由支持末尾命名 catch-all；可选段、可选 catch-all 和正则路径不在范围内。Fastify 插件可声明原生 wildcard；Go 代码注册仍不支持 wildcard。cgo 和持续服务更新的范围与实际验收分别见 [cgo](docs/cgo.md)及[运行代次](docs/runtime.md)；不承诺入口进程升级/崩溃不间断或长连接迁移。
- ReScript namespace、CommonJS、多输出规格和源码迁移不在已验证的支持范围内。
- Go 指纹扫描采用轻量 import / embed 分析，复杂导入与少见 glob 边界仍需继续验证。
- 公开入口仍为 HTTP/1.1；原生 TLS、HTTP/2、HTTP/3、证书自动申请与热轮换未提供。TLS 首波工作单独设计和验收。

## 开发文档

- [自由命名的 TS/ReScript 文件路由](docs/superpowers/specs/2026-12-13-free-route-names-design.md)
- [Go 文件路由命名 catch-all](docs/superpowers/specs/2026-12-13-go-catchall-design.md)

源码按功能放在各包的 `src/<功能>/`，测试放在 `test/<功能>/`。源码根目录只保留包入口；文件名使用简短单词，功能通过目录表达，例如 `generation/pointer.ts`。Go 平台后缀、ReScript 模块名等语言约定保留。

目录迁移后可先清理旧输出，再执行与 CI 对应的验证：

```sh
pnpm check:structure
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm verify:packages
pnpm verify:install
```

- [当前开发进度与待办](docs/progress.md)
- [统一路由与 Go 原生注册设计](docs/superpowers/specs/2026-12-12-unified-routing-design.md)
- [统一路由实现与跨平台验收计划](docs/superpowers/plans/2026-12-12-unified-routing.md)
- [Go Bridge IPC 原型结果](docs/superpowers/specs/2026-12-12-go-bridge-ipc-poc-results.md)
- [Go Bridge 生产接入计划](docs/superpowers/plans/2026-12-12-go-bridge-ipc-production.md)
- [构建管线安全设计](docs/superpowers/specs/2026-12-11-preview-build-pipeline-hardening-design.md)
- [Fastify 原生路由与插件设计](docs/superpowers/specs/2026-12-11-fastify-native-routing-design.md)

- [预览版设计规格](docs/superpowers/specs/2026-12-10-polyroute-preview-design.md)
- [实施计划](docs/superpowers/plans/2026-12-10-polyroute-preview.md)
- [PoC 验收矩阵](docs/superpowers/specs/2026-12-10-polyroute-preview-poc-matrix.md)
- [ReScript PoC 结果](docs/superpowers/specs/2026-12-10-polyroute-rescript-poc-results.md)
- [Go PoC 结果](docs/superpowers/specs/2026-12-10-polyroute-go-poc-results.md)
- [仓库开发约定](AGENTS.md)

## Fastify 插件

PolyRoute 使用 Fastify 5 的原生插件注册机制，配置中的 plugins 按声明顺序通过 FastifyInstance.register 加载。插件可使用 Fastify hooks、decorators、fastify-plugin 依赖与封装作用域；插件模块支持应用 package scope 中的 CommonJS 默认导出、ESM 默认导出和具名导出。

嵌入已有 Fastify 应用时，PolyRoute 继承宿主 decorators/hooks、嵌套 prefix 与关闭生命周期，不接管监听器；Manifest 路径相对于挂载位置。npm 插件使用 Node 原生 ESM import conditions 解析，保留 package exports 的条件顺序和限制。

CLI 管理的插件可以省略 routes。构建时先快照输入，在私有 Node 子进程完成原生 Fastify boot 后采集路由，由 Core 校验身份与 Go/Node 所有权，再把目录写入最终不可变 Manifest。正式启动和 rollback 必须与冻结目录一致；环境变化导致新增、缺失或改动路由时拒绝就绪。可选 routes 声明提供稳定 ID 和 method/path 断言，显式声明的路由未实际注册时拒绝；不会执行用户插件来扫描构建文件。

    export default {
      plugins: [{
        name: 'application',
        module: './app.mjs',
        options: { root: 'public' },
        includes: { root: 'public' },
      }],
    }

应用模块的文件路径选项可通过 includes 映射到项目内目录；资源会复制进不可变构建代次，开发模式跟踪文件增删改，rollback 恢复对应代次的文件快照。发现进程关闭后才构造最终代次，正式实例重新绑定最终资源路径；发现前后输入或快照被改写会拒绝候选。模块初始化可能在发现、验收和正式启动时重复执行，应按原生生命周期释放资源，避免依赖“只初始化一次”的外部副作用。

Node 插件保留 Fastify 原生静态、参数、可选参数、正则、同段多参数、末尾 wildcard 和 OPTIONS * 路由。Host 字符串/正则及版本条件进入冻结目录和路由身份；同一 URL 的不同条件分别校验，GET/HEAD 保持同条件身份。支持 TRACE、QUERY 及通过 Fastify addHttpMethod 注册的 Node HTTP 方法（CONNECT 隧道除外）；Go 和文件路由的方法集合不变。复杂 Node pattern 与 Go 可能重叠时采用保守检查，不能证明归属安全则拒绝构建。自定义 constraint strategy、stateful Host 正则和后置 onRoute URL/method/条件改写仍明确拒绝。直接 createRuntime/app.register(polyroute) 严格遵循所提供 Manifest，不自动发现宿主其他 routes。

CLI 的 plugins[].options 跨进程传递，只接受 JSON 值。需要函数、正则或连接实例时，用应用自己的原生注册模块创建和传递，不需要修改第三方 npm 包。例如配置 plugins: [{ name: 'app', module: './app.mjs' }]，app.mjs：

```js
import { createHash } from 'node:crypto'

export default async function app(scope) {
  scope.get('/digest', async () => ({
    hash: createHash('sha256').update('hello').digest('hex'),
  }))
}
```

普通 npm 库按 Node 原生 import/require 使用，不需要实现 Fastify 插件接口；Prisma、数据库、Redis、SMTP 客户端可以在业务模块中直接使用。连接、订阅和后台任务由应用模块创建，并在原生 onClose 中释放；发现和候选验证可能重复初始化，因此外部一次性迁移应在独立部署步骤执行。完整项目快照保留计算出的本地模块路径和运行时资源；npm 依赖由部署时的应用 lockfile/node_modules 提供，回滚不会恢复被替换的 node_modules 或外部数据库。

独立应用样例经公开 Gateway 加载 @node-rs/xxhash 的原生二进制和复制到项目内的 .node，执行 sql.js 的 Wasm SQL、Prisma 6.19.0 生成客户端的 SQLite 查询，以及 redis/nodemailer 客户端对本地协议测试服务的通信，验证通用 Node 运行行为、连接释放、资源更新与回滚。这些包只存在于私有测试应用中，产品没有针对包名的加载或适配分支。包的安装脚本、Prisma generate、目标平台 ABI、系统动态库和外部服务配置仍遵循该包自身要求。

Gateway 保留公开 Host，覆盖客户端伪造的转发头并生成实际客户端 IP/协议。独立 Node Runtime 验证私有 Gateway 边界；嵌入模式保留宿主 trustProxy 策略。直连 HTTP 的 protocol 为 http；上游 TLS 代理通过显式 `ingress.trustedProxies` 名单提供来源信息，最后一跳必须覆盖单个 XFF IP 与 XFP，详见[可信代理配置](docs/runtime.md#前置-https-代理)。连接池复用修复的历史对照见[基础性能验证](docs/superpowers/specs/2026-12-13-gateway-pool-results.md)。

PolyRoute 发布包只依赖 Fastify 核心及框架必要依赖，不捆绑可选 Fastify 生态插件。应用自行选择和安装业务依赖，框架通过保留标准 Node/npm 行为与应用共存。Go 路由仍由 Gateway 原生选择和执行，Go params 可通过 Request.PathValue("id") 读取。

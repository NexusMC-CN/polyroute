# PolyRoute

面向 TypeScript、ReScript 和 Go 的原生 API 路由框架。一个应用、一份运行期 Manifest、一个公开 HTTP 入口。

> 当前版本：`0.1.0-preview.0`，处于开发预览阶段。接口与构建约定仍可能调整。本地回归已覆盖三语言构建、开发更新和回滚；跨平台 CI 与真实 npm 安装仍需单独验收。本文以源码开发为入口，不代表 npm 发布已经完成。

## 工作方式

```text
PolyRoute CLI / Supervisor
  ├─ Go Gateway：唯一公开监听端口、路由匹配和健康检查
  │    ├─ Go Handler：编译到 Gateway，在同一进程直接执行
  │    └─ Node 路由：经带令牌的回环 HTTP 通道代理
  └─ Fastify Node Runtime：共享运行 TypeScript 和 ReScript Handler
```

TypeScript 和 ReScript 复用 Fastify 的原生 request / reply；Go 使用原生 `net/http`。框架统一路由发现、冲突检查、构建代次和分发，不提供跨语言共享内存或通用 RPC。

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
| `GET /users/me` | TypeScript 静态路由 |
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
polyroute build
polyroute start --host 127.0.0.1 --port 3000
polyroute dev --port 3000
polyroute rollback
polyroute rollback <generationId>
```

| 命令 | 行为 |
| --- | --- |
| `init` | 写入最小配置和三语言示例，不覆盖已有文件，不自动安装依赖 |
| `build` | 编译并校验候选代次，成功后更新当前代次指针 |
| `start` | 启动当前已构建代次；没有构建时尝试构建 |
| `dev` | 轮询输入变化，构建成功后切换代次；失败时保留上一成功代次 |
| `rollback [generationId]` | 恢复指定的不可变代次；省略 ID 时选择记录的上一代次 |

运行中的 `start` / `dev` 通过单独的本机 Supervisor 控制通道应用回滚。构建及回滚机制仍属于预览能力，完整回归状态见“当前边界与验证状态”。

## 配置

项目根目录放置一份 `polyroute.config.ts`，也可使用 `.js`、`.mjs` 或 `.json`；同时存在多份配置会报错。

```ts
export default {
  namespace: 'my-app',
  routesDir: 'src/routes',
  host: '127.0.0.1',
  port: 3000,
  tsconfig: 'tsconfig.json',
  rescriptConfig: 'rescript.json',
  goModuleDir: '.',
}
```

`namespace` 缺省时使用应用 `package.json` 的名称，再缺省为 `app`。路径配置相对于项目根目录，不能越出项目。TypeScript 配置文件通过 Node 加载，配置自身应使用可直接擦除的类型语法；业务 TypeScript 路由仍由应用自己的 `tsc` 编译。

## 路由约定

```text
src/routes/
  users/
    me/route.ts
    [id]/route.go
  catalog/route_CatalogRoute.res
```

目录决定 URL，文件类型决定语言。默认稳定 Route ID 由命名空间、语言和项目相对源码路径派生，内容变化不改变源码身份。

- 支持静态路径和单段 `[name]` 参数；参数名为 ASCII 标识符，例如 `[id]`、`[user_id]`。
- 首版方法为 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`。
- 同一方法的同形路径冲突会在构建时拒绝，参数名称不同不能绕过冲突。
- 静态段优先；大小写敏感，尾斜线精确匹配，查询字符串不参与路由选择。
- 未知路径返回 404，已知路径的不支持方法返回 405 和 `Allow`。
- GET 提供 HEAD 回退，显式 HEAD 优先且响应不含正文；OPTIONS 需要显式声明。
- URL 参数只解码一次；非法编码、编码分隔符和点段被拒绝。

### TypeScript

在 `route.ts` 中以大写方法名导出 Handler：

```ts
import type { Handler } from '@nexusmc/polyroute-typescript'

export const GET: Handler = async (_request, reply) => {
  return reply.send({ message: 'Hello from TypeScript' })
}
```

适配器读取项目本地 `tsc` 的有效配置与实际 emit 结果，不猜测运行入口。当前支持可由 Node 加载的 ESM 输出；`noEmit`、仅声明输出和 CommonJS 路由构建会明确拒绝。

### ReScript

路由保留在原目录，采用整个项目唯一的 `route_<UniqueModuleName>.res`，其中唯一名以大写字母开头。普通的重复 `route.res` 不受支持。方法名使用小写：

```rescript
type reply
@send external send: (reply, string) => unit = "send"

let get = (_request, reply) => reply->send("Hello from ReScript")
```

包内提供 `bindings/PolyRoute.res` 作为原生 Fastify request / reply 的绑定源码，接入时需将其纳入应用的 ReScript 编译源。当前构建约定为根目录 `rescript.json`、无 namespace、单一 `esmodule` 且 `in-source: true` 的输出。实际 JS 后缀通过编译器发现，不固定为 `.js`。

### Go

`route.go` 使用原生 `net/http` 方法签名：

```go
package users

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
    _, _ = w.Write([]byte(r.PathValue("id")))
}
```

路由目录视作完整 Go package。生成器保留同目录 helper、构建标签、平台文件后缀和 embed 资源，并检查 `internal` 导入范围。`[id]` 不会进入 Go import path；生成源码位于所属 module 的合法 `polyroute_generated/` 后代。框架不改写用户的 `go.mod` / `go.work`，首版拒绝 cgo。

## 构建与运行文件

- 构建期 Descriptor 与运行期 Manifest 分开，Go 运行条目只通过编译进 Gateway 的 `handlerKey` 查找。
- `generationId`、`nodeArtifactId`、`goRegistryId`、`gatewayArtifactId` 分别追踪整个代次、Node 产物、Go 路由注册和完整 Gateway 构建。
- Node-only 更新复用 Gateway；Go 变化会重建并短暂重启 Gateway，恢复同一公开地址。
- `.polyroute/builds/<generationId>/` 保存不可变构建，`.polyroute/current.json` 记录当前代次。不要提交运行令牌、指针或本机构建产物。
- 内部监听仅使用回环地址，Node 代理、Gateway 控制和 Supervisor 控制使用不同的随机令牌。

开发模式将 TypeScript / ReScript 编译器报告的实际输出与输入、相对 JS 依赖及资源路径写入代次元数据。手写 `.js`、`.mjs`、`.cjs` 会参与变更指纹；只有编译器实际生成的文件被排除，避免输出反过来触发更新。已记录依赖的删除与恢复同样参与指纹。

新指针在 `.polyroute/current.json` 中一起保存 `generationId` 和 `previousGenerationId`，通过一次原子替换提交；首次发布的上一代次为 `null`。旧版独立的 `previous.json` 仅在读取旧格式时兼容使用。Go 切换失败会恢复完整指针快照，失败候选不会成为上一成功代次。

组合更新中 Node 编译失败、Go 单独发布成功时，stdout 仍输出实际的新代次，stderr 保留编译诊断。失败更新恢复旧代次但更换 Gateway 进程时，也会输出新的进程信息；成功提交后清理旧 Node 失败只报告诊断。

## 包结构

| 包 | 职责 |
| --- | --- |
| `@nexusmc/polyroute` | 用户入口、配置及 CLI facade |
| `@nexusmc/polyroute-core` | 路由规则、身份、Descriptor 与 Manifest |
| `@nexusmc/polyroute-cli` | 命令、构建代次、更新和子进程管理 |
| `@nexusmc/polyroute-node` | Fastify 私有运行时 |
| `@nexusmc/polyroute-typescript` | TypeScript 类型与编译适配器 |
| `@nexusmc/polyroute-rescript` | ReScript bindings 与编译适配器 |
| `@nexusmc/polyroute-go` | Go package 映射、Gateway 模板及构建器 |
| `@nexusmc/polyroute-autoload` | 三语言路由发现与构建入口关联 |
| `@nexusmc/polyroute-plugin` | Node 静态插件依赖和 hooks / decorators |
| `@nexusmc/polyroute-shared` | 内部 HTTP Header、readiness 和 reload 协议 |

## 当前边界与验证状态

- 这是开发预览快照，尚未宣称完成全部发布验收。
- 2026-12-11 本地 Windows 验证：26 个测试文件、311 个用例通过，包含三语言 HTTP、开发更新和运行中回滚；十个包构建及类型检查通过。Linux 和 macOS 以 GitHub CI 实际结果为准。
- CI 包含 Windows、Linux、macOS，支持 push、pull_request 和手动触发，执行目录规范检查、构建、类型检查、测试和包内容验证。工作流已配置不代表远端检查已经通过。
- 首轮自动 CI 已触发，但 GitHub 因账号付款状态或 Actions 支出上限阻止三个平台任务启动；需解除账号限制后重跑。具体运行记录见[开发进度](docs/progress.md)。
- 首版不支持 catch-all、可选段、正则路由、cgo、WebSocket、无停机 Go 更新或跨运行时插件。
- ReScript namespace、CommonJS、多输出规格和源码迁移不在已验证的支持范围内。
- Go 指纹扫描采用轻量 import / embed 分析，复杂导入与少见 glob 边界仍需继续验证。

## 开发文档

源码按功能放在各包的 `src/<功能>/`，测试放在 `test/<功能>/`。源码根目录只保留包入口；文件名使用简短单词，功能通过目录表达，例如 `generation/pointer.ts`。Go 平台后缀、ReScript 模块名等语言约定保留。

目录迁移后可先清理旧输出，再执行与 CI 对应的验证：

```sh
pnpm check:structure
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm verify:packages
```

- [当前开发进度与待办](docs/progress.md)

- [预览版设计规格](docs/superpowers/specs/2026-12-10-polyroute-preview-design.md)
- [实施计划](docs/superpowers/plans/2026-12-10-polyroute-preview.md)
- [PoC 验收矩阵](docs/superpowers/specs/2026-12-10-polyroute-preview-poc-matrix.md)
- [ReScript PoC 结果](docs/superpowers/specs/2026-12-10-polyroute-rescript-poc-results.md)
- [Go PoC 结果](docs/superpowers/specs/2026-12-10-polyroute-go-poc-results.md)
- [仓库开发约定](AGENTS.md)

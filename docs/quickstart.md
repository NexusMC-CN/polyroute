# 快速开始

适用版本：`0.3.0`。[文档目录](index.md) · [配置与路由](../README.md#配置) · [部署指南](deployment.md)。

仓库已使用 `0.3.0`，本轮尚未执行 npm 发布或创建发行 tag。可以先从源码运行随仓库提供的示例；下方发行包安装流程仅在对应版本实际发布后使用。文中的命令是操作说明，本次版本整理未执行它们。

## 准备环境

- Node.js 24 或更高版本。
- Go 1.26 或更高版本，并把 `go` 加入 PATH；只有 Node 路由的 CLI 托管应用也需要 Go。
- 仓库开发使用 pnpm 11.25.0。
- 应用自己的 TypeScript / ReScript 编译器；新建模板分别固定为 7.0.2 和 12.3.1。启用 cgo 时另外准备[目标平台的 C/C++ 工具链](cgo.md)。

## 从源码运行三语言示例

```sh
git clone https://github.com/NexusMC-CN/polyroute.git
cd polyroute
pnpm install --frozen-lockfile
pnpm build
cd fixtures/polyglot-app
node ../../packages/cli/dist/cli.js dev
```

默认地址为 `http://127.0.0.1:3000`。`GET /profiles/me`、`GET /users/42` 与 `GET /catalog` 分别使用 TypeScript、Go 和 ReScript 路由；`/livez` 与 `/readyz` 用于存活和就绪检查。端口占用时可追加 `--port 3001`；`--port 0` 则由操作系统分配端口，以启动 JSON 输出为准。

源代码示例不需要先从 npm 安装尚未发布的 `0.3.0`。从仓库其他目录调用 CLI 时，按实际位置调整 `packages/cli/dist/cli.js` 的相对路径。

## 使用发行包创建应用

以下流程的前提是十个 `0.3.0` 发行包已实际发布并可从使用的 registry 获取。若 registry 尚无该版本，继续采用上面的源码示例；不自动换用预览版。

在一个新的空目录中执行：

```sh
mkdir my-app
cd my-app
pnpm dlx @nexusmc-cn/polyroute@0.3.0 init
pnpm install
pnpm dev
```

`init` 生成 `package.json`、PolyRoute 配置、Go module、编译器配置和三语言路由，不自动安装依赖，也不覆盖已有文件。模板的 `@nexusmc-cn/polyroute` 依赖取自所用 CLI 包的版本，因此应由 `0.3.0` CLI 初始化。

生成的三个业务入口为：

| 请求 | 文件 |
| --- | --- |
| `GET /hello` | `src/routes/hello/route.ts` |
| `GET /go-health` | `src/routes/go-health/route.go` |
| `GET /catalog` | `src/routes/catalog/route_CatalogRoute.res` |

普通 TS/ReScript 文件可以使用其他合法名称，目录决定 URL；ReScript 完整模块名仍须在编译项目内唯一。Go 文件路由使用 `route.go`。详见 [README 路由约定](../README.md#路由约定)。

## 日常开发与运行

在已安装依赖的应用目录中：

```sh
pnpm dev
```

`dev` 监听输入，构建健康候选后再切换；失败时保留上一成功代次。Node-only 变化复用 Go Gateway，Go 变化通过稳定入口切换应用代次。`Ctrl+C` 触发有界清理，已有长连接仍可能因排空到期而断开。

查看已构建路由、单独构建及运行：

```sh
pnpm build
pnpm exec polyroute routes
pnpm exec polyroute routes --json
pnpm start
```

`routes` 读取当前已构建代次，不显示尚未构建的源码。`build`、`start` 和 `dev` 不代替安装依赖、生成数据库客户端或迁移数据库；安装方法见[依赖指南](dependencies.md)。

## 接下来

- 按 [README](../README.md)添加文件路由、Go 注册入口和 Fastify 原生插件。
- 需要跨语言函数调用时阅读 [Go Bridge](bridge.md)；公网 WebSocket/SSE 见[公开流式路由](streaming.md)。
- 部署 HTTPS 时使用[前置代理方案](deployment.md#https-与真实来源)，不要向 PolyRoute 配置尚不存在的证书字段。
- 已有预览版应用先阅读[升级指南](upgrade.md)，框架换版与业务代码代次回滚是不同操作。

# 安装依赖

适用版本：`0.3.0`。框架安装、从源码启动与新建应用见[快速开始](quickstart.md)，已有项目换版见[升级指南](upgrade.md)。下文面向应用自己的业务依赖。

## npm 依赖与运行期资源

在应用自己的目录使用 npm 或 pnpm 正常安装依赖，普通业务库不要求适配 Fastify：

~~~sh
npm install @prisma/client redis nodemailer
npm install --save-dev prisma
# 按所安装 Prisma 版本配置 schema、数据库 URL 和需要的驱动适配器后：
npx prisma generate
~~~

由所选包管理器执行包所需的安装流程；使用 pnpm 且其策略阻止依赖安装脚本时，按包管理器提示批准实际需要的依赖构建。PolyRoute 不替代包管理器，不自动关闭安装脚本，也不把 npm 依赖压成一个 JavaScript 文件。build/dev/start 不代替应用执行依赖安装、Prisma generate 或数据库迁移。

应用代码在真实 Node 子进程中使用原生 import、require、createRequire、fs、网络和子进程 API。npm 包保持在应用的实际 node_modules 中，包含平台可选包、.node、Wasm 文件及安装或生成流程产物。部署时保留应用目录与 node_modules 的正常相对关系；不把跨平台构建出的原生二进制当作通用可执行文件，需满足包要求的操作系统、CPU、Node ABI／N-API 和系统库。

项目自己的所有普通文件和空目录默认保存到 generation 的 node/project/，保留 package scope、自引用和相对路径。计算出的本地 import/require、任意文件后缀、.node、.wasm、模板和运行时延迟读取都不需要静态依赖声明。项目内链接复制其目标内容，目标必须在项目内且不能形成目录环；node_modules 不遍历，包管理器依赖链接按原布局加载。排除 .git、.polyroute、node_modules、coverage、.rescript、lib/bs 和 polyroute_generated 等内部目录。

import.meta.url 和 __dirname 指向冻结文件树，process.cwd() 保持原应用根目录，绝对路径访问原文件系统。为日志、上传文件、SQLite 数据库等可变状态配置排除规则，并在应用根目录或外部路径读写：

~~~ts
export default {
  nodeSnapshot: { exclude: ['data', 'uploads', 'logs', '**/*.log'] },
}
~~~

规则是项目相对的正向 glob，匹配目录时跳过整个目录；例如 data 排除该目录及其内容。被排除的应用入口会使构建报错；显式 plugins[].includes 仍可冻结单独资源并把最终绝对路径传给插件选项。资源增删改进入开发指纹，Node 更新复用 Gateway；Go-only 更新继续复用上一份 Node 快照。

回滚恢复该 Node 代次冻结的代码、目录和资源，不回滚应用 node_modules、运行期数据或外部数据库。发现、候选验证和正式启动可能多次初始化应用模块；把连接释放放入应用 onClose，把一次性数据库迁移放在独立部署步骤。

私有 fixtures/node-runtime 应用使用真实 @node-rs/xxhash 原生扩展、sql.js Wasm、Prisma 6.19.0 生成客户端 SQLite 查询，以及 redis 和 nodemailer 对本地协议测试服务的通信。这些依赖仅用于验证标准 Node/npm 行为，不进入任何框架包的依赖或适配代码；后两者不替代生产 Redis/SMTP、TLS、认证及服务端版本验收。框架发布包不捆绑可选 Fastify 生态插件，必要的 Fastify 核心传递依赖保留。

## Go 依赖

在应用目录执行显式安装命令，再直接使用 Go 包：

~~~sh
pnpm exec polyroute go get github.com/google/uuid@v1.6.0
~~~

~~~go
package example

import (
    "net/http"
    "github.com/google/uuid"
)

func GET(w http.ResponseWriter, r *http.Request) {
    _, _ = w.Write([]byte(uuid.NewString()))
}
~~~

命令读取应用的 PolyRoute 配置，在 `goModuleDir` 指定且含有 `go.mod` 的目录中运行原生 `go get`。默认目录是应用根目录。多模块项目应明确选择 Gateway 所用模块：

~~~ts
export default {
  goModuleDir: 'backend',
}
~~~

Go 负责解析该模块适用的 `go.work`、`replace`、模块代理、私有模块和校验配置。也可以进入对应模块目录直接运行相同的 `go get` 命令。PolyRoute 不提供独立的 Go 包管理器。

显式安装可按 Go 的原生规则更新 `go.mod`、`go.sum`，包括依赖要求的 `go` 指令调整；使用本地 Go 工具链，不自动下载新的 Go 工具链。PolyRoute 不运行 `go work` 命令。依赖要求的 Go 版本高于已安装工具链时，安装会失败并显示 Go 的诊断，需要先自行安装合适版本。

入口只支持 `go get` 和一个或多个模块或包查询，例如 `example.com/module@v1.2.3`；不转发 `-u`、任意 Go 标志、本地路径或 `go@...` / `toolchain@...`。需要高级 Go 操作时，在模块目录使用原生 Go 命令。

`build`、`dev`、`start` 不安装依赖，不升级 Go 指令，也不重写 `go.work`。构建继续遵循原生 vendor 选择，其余情况使用 readonly；缺少模块、校验项或不兼容版本会使新构建失败，活动 generation 继续提供服务。

新建应用模板使用 Go 1.26.0，并固定 Windows IPC 所需的 `github.com/Microsoft/go-winio v0.6.4`、`golang.org/x/sys v0.49.0` 及校验项。初始化保留已有文件；已有模块需要显式安装时可执行：

~~~sh
pnpm exec polyroute go get github.com/Microsoft/go-winio@v0.6.4 golang.org/x/sys@v0.49.0
~~~

新建模板同时生成 internal/polyrouteipc/deps_windows.go，用平台限定的 blank imports 保留这两个依赖，避免 go mod tidy/vendor 把仅由生成 Gateway 使用的依赖移除。只有 init 创建了新 go.mod 时才写此 anchor 和初始 go.sum；已有模块不添加文件或改动校验项。

已有应用若使用 vendor，需要自行在所属模块保留同等 imports，再显式更新 vendor：

~~~go
// internal/polyrouteipc/deps_windows.go
package polyrouteipc

import (
    _ "github.com/Microsoft/go-winio"
    _ "golang.org/x/sys/windows"
)
~~~

~~~sh
go mod vendor
# workspace 使用 go work vendor；按自身模块布局在对应目录执行。
~~~

普通只读 workspace 构建会在私有副本中解析并更新需要的 workspace 校验项，原 go.work/go.work.sum 不变，use 与本地 replace 的相对路径按原 workspace 解析。显式安装仍使用应用原生 workspace；开发者负责自己的 go work sync/vendor 操作。缺失或不兼容依赖的诊断会指出模块目录、固定版本及安装方法，不静默下载工具链或回退其他传输。

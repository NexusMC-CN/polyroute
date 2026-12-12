# 安装 Go 依赖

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

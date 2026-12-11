# PolyRoute Go 源码映射 PoC 结果

2026-12-10 在 Windows amd64 上使用 Go 1.26.3 和 pnpm 11.25.0 验证。

## 编译和运行

- 从临时 fixture 的 module 根运行 `go list -m -f '{{.Path}}'`，返回 `fixture.example/mapping-app`。源码位于 `src/routes/users/[id]`。生成的 Go import path 为 `fixture.example/mapping-app/src/polyroute_generated/routes/route_316992f1c1ce32aa`，其中 key 取 `go.user-by-id` 的 SHA-256 前 16 位十六进制字符。
- 将生成路径写入临时 fixture 的 probe 后运行 `go build -o <临时目录>/probe.exe ./probe`。启动生成的二进制，向随机回环端口请求 `GET /users/42`，HTTP 200 响应包含 `id=42`、`same-package-helper`、`root-internal`、`nested-internal`、`workspace-dependency`、embed 的 `{"type":"user"}` 和 `platform=windows`。
- 两个本地 `internal` import 的可见根分别为 module 根和 `src/`。静态预检选取最深的共同允许根 `src/`，实际编译验证该位置合法。无本地 `internal` import 的测试将目标放在 module 根下。
- probe 使用 fixture 的 `go.work`，通过其中的 `replace` 解析本地工作区依赖，测试禁用远程 Go module 下载。编译和请求结束后，测试核对 `go.mod` 和 `go.work` 的原始字节。
- 生成包保留同目录 Go 文件和平台约束，按相对路径复制 `assets/schema.json`，排除 `_test.go`。每个测试使用独立临时目录。

## 预检边界

- 测试验证绝对源码路径、路径穿越、越出 module 的相对路径、指向符号链接的生成路径，以及点开头的生成根均在复制前被拒绝。
- 不相交的本地 `internal` 可见根、需要重写的非法 Go import、包含 Go 源码的子包和 `import "C"` 均返回明确错误。
- import 路径预检遵循 Go 1.26 的路径语法，包括首字符短横线、首个点之前以 `~数字` 结尾的 Windows 短名称，以及 `std` 等只能用于 Go 命令的元包名。回归测试核对拒绝后未创建生成目录。
- 一个批次出现重复 key 时，在创建任何结果目录前结束。目标目录已存在时拒绝覆盖，测试核对已有包内容。显式 Route ID `../../.polyroute` 也只通过哈希派生目标路径。

## 验证范围

`pnpm --filter @nexusmc/polyroute-go test -- go-mapping-poc.test.ts` 通过 17 项测试。本次实际运行的平台为 Windows amd64。Linux 和其他平台的构建标签文件均被保留，平台选择仍待相应系统的 CI 验证。

PoC 使用测试目录中的映射器和独立 Go HTTP probe。映射器在测试调用方独占的临时 fixture 中运行，用 Go 标准库解析各生产文件的 import，验证本地直接 imports 的 `internal` 约束，剩余的依赖解析交给 Go 编译器。生产 Gateway、不可变代次发布和失败回滚由后续任务实现。

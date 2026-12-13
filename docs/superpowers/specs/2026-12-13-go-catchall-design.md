# Go 文件路由的命名 catch-all

日期：2026-12-13。用户已明确要求支持 `[...path]`，一次接收 `a/b/c` 这样的多级路径；此需求更新旧预览版对 Go catch-all 的排除。

## 行为

`files/[...path]/route.go` 匹配 `/files/a`、`/files/a/b/c`；标准 Go Handler 用 `r.PathValue("path")` 读取 `a` 或 `a/b/c`。catch-all 只能放在最后一段，名称与单段参数一样合法且不可重复。必须有至少一个非空路径段；空余量、重复分隔符和末尾空段不匹配。可选 catch-all、非末尾 catch-all、正则和 Go 代码注册 wildcard 不在本次范围。

静态 > 单段参数 > catch-all；同结构同方法冲突，即使 catch-all 名称不同。Go 与 Node 沿用 Core 的所有权校验，不允许 Go catch-all 静默覆盖更具体的 Node route。已有 Node wildcard fallback 可与更具体 Go route 共存。

## 合约与分层

Core 的目录解析新增显式 catchAll 选项，仅 Autoload 的 Go 路由启用。生成规范路径 `/files/*` 并记录命名 catch-all segment；不改变 Fastify 的 wildcard 路径语义。Go Descriptor、Manifest 和 GatewayGoRoute 增加可选 `catchAllParam`，用于把 wildcard 捕获映射到 PathValue 的名称。此字段仅 Go wildcard 路由可用，必须是合法标识符且不与其他参数重名；Go wildcard 必须携带它。原非 wildcard Manifest 无须新增字段。

CLI 的初始构建、Go identity、Node-only 复用和 generation Manifest 均保留此字段。Gateway 将名称与 method/path 一起编入 registry，加载及 reload 时严格比较；改名改变 Gateway/registry identity，不能只修改运行期清单。源码包继续映射到合法派生 Go package，不把 `[...path]` 放进 import path，不改 go.mod/go.work。

## 请求处理与验收

Gateway 先对原始各段执行现有一次解码和路径校验，拒绝编码分隔符、无效 UTF-8 和点段；通过后才用 `/` 连接余段。HEAD 回退、OPTIONS/Allow、middleware 和原代次回滚沿用现有机制。

测试先红后绿：Core 目录/Manifest/所有权；Autoload/Descriptor；真实 Go Gateway 的优先级、命名捕获、单次解码、HEAD/OPTIONS、伪造 Manifest 拒绝；CLI 公网与 Node-only 复用保留字段。最后运行完整构建、类型、测试、包及仓库外安装验证。

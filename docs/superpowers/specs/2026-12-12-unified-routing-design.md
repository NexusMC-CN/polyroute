# 统一路由入口与 Go 原生注册

日期：2026-12-12。用户已批准并要求实现、修复 Linux/macOS CI、提交 PR。

保留文件路由与原生代码注册两个入口，合并为 Core 校验的同一 Manifest。Node 使用 Fastify 原生注册，Go 使用标准 http.Handler，通过应用导出的 RegisterRoutes 接收结构接口 `interface { Handle(string, string, http.Handler) }`。不新增 Go SDK/module；应用可自行命名该接口。配置只指定 Go package/function，不逐条重复 URL。Go 不经过 Fastify/Bridge。

一个可选的 polyroute.config.ts 增加 routing：filesystem 为 false 或 {directory?, prefix?, exclude?, routeParams?}；go 为 [{package, function}]。默认保持旧 routesDir/routeParams 行为；显式新旧同义设置冲突时报错。关闭扫描不要求 routes 目录存在。入口文件继续 route.ts、route.go、route_<UniqueModuleName>.res；helper 不自动公开。

Go 注册在私有构建阶段执行，收集 method/path 和来源，以稳定身份冻结目录。生成 Gateway 调同一注册函数绑定真实 handler，并在就绪前核对完整目录；重复、nil handler、非法方法/路径、目录漂移均失败。注册包、依赖、embed、编译配置和目录进入 Go 身份；保留 internal 可见性，不修改 go.mod/go.work。Node-only 更新不得重编 Go。公开注册与私有 Bridge 分离。

冲突不按来源或加载顺序覆盖，保留 Core 已有跨 Runtime 所有权规则和 HEAD/OPTIONS 语义。候选失败保留旧 generation。新增 polyroute routes [--json] 展示当前构建的 method/path/language/definition/source；无构建时明确要求 build，不静默展示过期源码。开发修改走现有 immutable generation 更新和 rollback。

首轮不新增 route.config.json、跨语言 Hook/Schema 引擎、自定义 matcher 或 Go 动态包加载。修复 CI 必须从失败日志追溯根因，保留三平台完整验收，不跳过失败测试。

所有 Route ID 由 Core 派生；清单采用确定排序，同一 generation 的数组不受 Gateway 复用路径影响。同一个可导入 Go 包直接包含 route.go 和注册入口时，两类绑定复用该原始 package，避免全局状态与 init 分裂；其余文件路由继续使用既有安全包映射。注册函数只接受一个 Registrar 参数且无返回值，错误签名明确拒绝，不静默忽略返回的 error。

# PolyRoute 开发进度

更新日期：2026-12-15。当前仓库版本为 `0.3.0`，npm 发布与发行 tag 尚未执行。远端三平台以相应提交 checks 为准，下方测试数量是各轮次的历史快照。

## 0.3.0：版本与教程收敛（2026-12-15）

按用户确认，将十个包从 `0.2.0-preview.1` 统一调整到不带预发布后缀的 `0.3.0`，同步固定 workspace 依赖、锁文件及两处版本断言。包名、公开入口和运行时实现保持原样。

更新 README 与当前主题指南，补充[文档目录](index.md)、[快速开始](quickstart.md)、[部署](deployment.md)、[升级](upgrade.md)和[版本说明](releases/0.3.0.md)。本版收敛已有路由、cgo、稳定入口、恢复、可信代理与 Bridge v3；原生 TLS、HTTP/2/3 和证书管理仍未提供，TLS 首波另立工作范围。

按用户要求，本轮不运行测试、构建、类型检查、打包或安装验证；仅静态审阅版本一致性、文档链接和变更范围。下方预览阶段的测试记录保留原版本与冻结提交，不作为 `0.3.0` 的新验收。本轮不执行 npm publish，也不查询或宣称远端 CI 通过。

## 0.2.0-preview.1：恢复、可信代理与 Bridge v3（2026-12-15）

十包统一升级到 0.2.0-preview.1，同步固定的 workspace 依赖、锁文件、CLI init 版本期望和包版本校验。运行时增加同代次恢复与可信代理名单；Bridge 保留 v2 unary，新增 v3 对称会话、双向 bytes stream、Go→Node 回调、文件路由 helper 和 ReScript 绑定。公开入口保持 HTTP/1.1，TLS/H2/H3 交给前置代理。

实现阶段冻结于 f369fc4 的 Windows 验证为 108 个测试文件、909 项通过、6 项条件跳过，并通过构建、类型、结构、十包打包和仓库外安装；详见 [Bridge v3 验证记录](superpowers/specs/2026-12-15-bridge-v3-results.md)。本次版本号更新按用户要求未重新运行测试、构建、类型检查或安装验证，上述数量是实现阶段的历史结果。Linux/macOS、Go -race 和最终独立审查仍待补；不执行 npm publish。

## 同代次运行时恢复与停止预算（2026-12-15）

已加入 Node 单独故障、Bridge 会话断开、Go Gateway / Ingress 退出或持续不健康时的同代次恢复。恢复只使用当前不可变代次，不编译或提交指针；具体 reload/switch ACK 未确认时保留候选和目标，等待后续恢复显式重提。Node/Fastify facade 的新调用在 IPC 会话失效后最多发起一次重新认证；已发送业务调用不重放。

恢复的启动及控制操作最多等待 20 秒，另保留最多 10 秒清理预算；Supervisor 的单个子进程停止尝试最多 3 秒，Ingress 启动失败清理同样使用 2 秒宽限与 1 秒强制退出等待。正常 close 停止调度、取消待处理恢复，再按 Ingress、Go、Node 顺序清理已跟踪进程。CLI 入口保持 HTTP/1.1；TLS、HTTP/2、HTTP/3 由前置代理承担。

可信代理配置已实现，默认不信任任何转发头，明确匹配直接 peer 的 IP/CIDR 后才接受单一 XFF/XFP；Go 与 Fastify 获得同一真实来源，Go TLS 状态不伪造。信任策略只在应用重启生效，watch 修改不重建业务代次，故障恢复保持启动值。

冻结点 `5c44b4b` 全仓验证：98 个测试文件、851 项通过、6 项条件跳过；构建、类型、结构（246 个代码文件）、十包检查与仓库外安装通过。随后取消边界的单点修复另经三文件五项、构建/类型/结构定向验证；完整结果、失败定位和独立审查限制见[本轮验收记录](superpowers/specs/2026-12-15-recovery-proxy-results.md)。

分任务实现与验证记录：[运行时恢复](superpowers/sdd/2026-12-14-runtime-recovery/task-2-report.md)、[停止预算与关闭清理](superpowers/sdd/2026-12-14-runtime-recovery/task-3-report.md)。

## 0.2.0-preview.0：cgo 与 Go 持续服务更新（2026-12-13）

从 preview.1 提交 261a2cc 独立开发。用户确认 Bridge 流式调用另立里程碑，本版聚焦原生 cgo、稳定 Go 入口和应用代次切换。[设计](superpowers/specs/2026-12-13-preview2-runtime-design.md)、[计划](superpowers/plans/2026-12-13-preview2.md)、[cgo 边界](cgo.md)、[运行代次](runtime.md)。

十包保留原名并统一 0.2.0-preview.0。入口二进制与 artifact ID 保存在代次元数据，Core generation identity 覆盖入口；运行期 Manifest 继续分离 Go/Node artifact 与编译注册表。私有 Go Gateway 验证入口凭证后恢复真实来源，Node-only 保持两个 Go PID。Go 更新先启动健康候选再切流，旧请求/流固定旧代，排空后关闭旧 Go/Node。

真实回归先复现 Go 更新使旧请求失败、Go-only 排空吞掉同期 Node 编辑、入口切换确认丢失后先停候选导致 502；修复后定向验证普通请求、Node-only、候选失败、指针恢复、回滚与入口 PID。入口另外验证非法目标/身份拒绝、尾随 readiness 数据拒绝、来源头防伪、编码 URL、SSE 与 WebSocket 固定原后端。

cgo 使用原生环境与 C 编译器预检，路由映射保留 native 文件，native 源码与 flags 进入构建身份。已使用校验 SHA-256 的 llvm-mingw 20261202 在 Windows 实跑 C helper；最终原生专项结果见下方，不把本机结果当成远端三平台验收。

独立规格/质量审查发现两项缺口，均先复现再修复：普通可导入 cgo package 的嵌套 .inc 既未进入框架身份，也可能命中 Go 缓存；现递归散列本地 native 资源，并仅在构建子进程追加私有摘要 CPP 宏。入口恢复未确认时清理候选会关闭可能仍在服务的目标；现留存候选，恢复循环确认切回后再按 Go→Node 清理，并覆盖当前 Go/入口崩溃与有界停止。native 29 项及恢复 21 项定向检查通过。后续真实连续 Node 编辑回归另复现 A→B 排空中写 C 却停在 B，冻结候选输入确认后，新用例及 application/inputs/reuse 27 项通过。

验收中发现 CLI 真实构建测试的并发预算不足：首轮 catch-all 初次 dev 启动等待 35 秒超时，孤立复测 20.73 秒通过；限制四个文件 worker 后，Go 注册路由更新仍超过原有 30 秒通知预算。通过临时记录实际 Go 子进程，复现该失败，并确认 v2 输入相关的发现、构建及发布后复核跨度至少 30.53 秒，命令均正常退出；同一路由测试单独执行两项均通过。CLI 测试改为单文件 worker，避免多个测试同时驱动完整 Go/ReScript 构建；保留全部平台、用例、原有超时与断言。该记录说明测试调度边界，不将超时归为已证实的生产更新故障；最终 CLI 整包 27 文件、170 通过、1 条件跳过。

最终冻结运行时代码，在 Windows x64、Node 24.13.0、Go 1.26.3 串行执行 pnpm check:structure（235 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（89 文件、791 通过、6 条件跳过）、pnpm verify:packages、pnpm verify:install 和 git diff --check，全部退出 0。随后使用 POLYROUTE_CGO_TEST=1、CGO_ENABLED=1 与已核验的 Clang 工具链执行 cgo.test.ts，7 项全部通过，补跑常规流程跳过的 5 项原生用例；余下 1 项为未启用的网络条件用例。完整输出保存在本工作区 .codex/preview2-verified/。

十包真实 tarball 在仓库外安装后，CLI init/build/dev、三语言/自由命名/catch-all 路由、原生 Go 注册、私有 Bridge、Node-only 静态资源更新和 rollback 均通过。保留 261a2cc 及独立第一阶段分支，本版单独本地提交；本轮未推送、未发布 npm，也未执行新分支的远端 CI。Linux/macOS 的运行与 native cgo 验收仍待对应平台，不以本机结果代替。

## 0.1.0-preview.1 与后续版本划分（2026-12-13）

从 main 2c86fa3 建立独立工作区，完成 [43 项能力盘点](superpowers/specs/2026-12-13-release-milestones-design.md)。0.1.0-preview.1 保持现有架构，补 Gateway 有界关闭、十包一致版本和安装验证。0.2.0-preview.0 先完成 cgo、稳定公网入口与 Go 代次切换；用户已确认 Bridge 流式调用另立里程碑。

Gateway 停止改为认证控制操作：停止公开接入、给普通请求最多约 1 秒排空，再关闭剩余 HTTP/升级连接；Supervisor 保留 3 秒强制退出。普通请求排空完成前保留 Node 后端。新回归先复现旧控制路径 404 和 CLI 关闭导致 Go/Node 请求 ECONNRESET，再完成修复；直接/候选 Gateway 两种路径与真实 CLI 生命周期测试通过。完整验证结果如下。

本轮 Windows x64、Node 24.13.0、Go 1.26.3 完整串行验证：pnpm check:structure（226 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（82 文件、780 通过、1 条件网络跳过）、pnpm verify:packages、pnpm verify:install、git diff --check 均退出 0。仓库外真实十包安装验证三语言、自由命名与 catch-all、原生注册、私有 Bridge、Node-only 资源更新和 rollback，并核对十包版本及内部依赖均为 preview.1。源码/规格进行了内联自查；本轮没有可用的独立审查分派工具，不声称获得独立代码评审。该分支未运行远端 CI、未发布 npm。

## 自由命名文件路由（2026-12-13）

TS/ReScript 文件路由取消固定文件名限制，按公开 HTTP 方法识别，目录继续决定 URL；无方法的辅助模块、声明文件和私有绑定跳过。旧入口兼容并保留严格诊断。ReScript 在原目录用项目编译器构建，保留真实模块唯一性、配置、相对资源和实际输出后缀。旧前缀去除后的名称不再被额外保留。

定向验证：Autoload 49 项、ReScript 34 项、CLI integration 5 项通过。真实编译器另复现并验证 .resi 接口只公开 label 时隐藏 get；扫描同步遵循接口可见性。公网覆盖普通命名入口、routes 清单、helper 跳过、Node-only 更新、失败保留旧代次和 rollback；同一 CLI 用例在临时恢复旧扫描实现后按预期失败，当前产物已按字节还原并复验。规格见[自由命名路由](superpowers/specs/2026-12-13-free-route-names-design.md)。

## Go 文件路由命名 catch-all（2026-12-13）

支持末尾 `[...name]`，例如 files/[...path]/route.go 匹配 /files/a/b/c，Handler 通过 r.PathValue("path") 读取 a/b/c。至少一个非空段；静态 > 单段参数 > catch-all。目录名不进入 Go import path；项目 module/workspace 不改写。catchAllParam 由 Core 验证并进入构建描述、运行期 Manifest、Gateway/registry 身份与编译注册表，运行期不能单独篡改名字。Node-only 更新保留名称并复用 Gateway。Go 代码注册 wildcard、Node 文件目录 catch-all、可选段仍不在本次范围。

真实公网断言覆盖多段捕获、单段与静态优先、单段参数组合、HEAD/OPTIONS/405、空段拒绝、一次解码、编码分隔符/点段/无效 UTF-8 拒绝、篡改清单拒绝及 Node-only 复用。跨 Go/Node 所有权与同形冲突继续在构建时校验。规格见[Go catch-all](superpowers/specs/2026-12-13-go-catchall-design.md)。

本地 Windows 最终验证：`pnpm check:structure`（214 个代码文件）、`pnpm build`、`pnpm typecheck`、十包 `pnpm verify:packages` 与仓库外 `pnpm verify:install` 均退出 0。独立安装验证自由命名 TS/ReScript、Go catch-all、原生注册、私有 Go bridge、资源更新和 rollback。最终逐包覆盖 77 个文件、738 项通过、1 项按默认配置跳过的网络测试。未运行本分支远端 CI，未发布 npm。

验证观察：首轮 `pnpm test` 全量为 737 项通过、1 项跳过；新增 .resi 回归后，第二轮全量有一次 CLI 初次启动控制 HTTP 探测 `fetch failed`，其余包通过。该单例隔离复验、带底层网络诊断的 CLI 整包复验（20 文件、136 通过、1 跳过）和顶层包 2 项均退出 0；20 次控制监听器复用探针也未复现。未将原因归咎于环境，也未放宽断言或修改生产启动逻辑；偶发启动探测失败保留为稳定性观察项。本轮实现与 diff 进行了本地规格和质量自查；实现/审查代理分派不可用，未声称获得独立代码审查。

## Go Bridge 阶段 C、公开流与 Go 依赖（2026-12-12）

生产 Bridge 已切换为静态 registry + v2 本机 IPC unary JSON/bytes，包含 async Fastify/ReScript facade、插件启动握手、rebind ACK、Go 更新/崩溃恢复/rollback，以及旧 HTTP API 的迁移诊断。新增 `polyroute go get`，实测下载 UUID 后 Go route 导入、编译并服务依赖结果；普通构建保持 readonly/vendor。公开 WebSocket/SSE 通过同一 Gateway 端口工作，Go 使用 net/http，Node 使用 Fastify 原生插件和 handler，流连接保留在原代次并按界限关闭。

最终验证：`pnpm typecheck`、`pnpm build`、`pnpm test`（77 个文件、702 项通过、1 项默认网络跳过）、网络启用的 Go 依赖验收（3 文件/11 项）、真实公开流验收（5 文件/17 项）、`pnpm check:structure`（214 文件）、`pnpm verify:packages` 与 `pnpm verify:install` 全部退出 0。独立审查发现的缓冲 SSE 启动超时缺口已先红灯复现后修复并定向复审。

冻结源码性能抽样 36 组全部完成，636,443 次调用零错误。250 ms 预热试跑显示首轮差异，最终报告提高到 1 秒预热并记录三轮吞吐/P99。验收只在 Windows x64、Go 1.26.3 上实跑；Linux/macOS UDS 和 Go race 仍待对应平台/工具链。详见[阶段 C 结果](superpowers/specs/2026-12-12-go-bridge-ipc-runtime-c-results.md)。

## 统一路由与跨平台修复（2026-12-12）

一个 routing 配置支持关闭文件扫描、扫描目录、静态 prefix、exclude 和动态目录；保留 routesDir/routeParams 兼容并拒绝相互矛盾的设置。Go 包导出 RegisterRoutes，通过结构接口 Handle(method,path,http.Handler) 注册，不依赖新 Go SDK；Node 保留 Fastify 原生方式。Core 负责身份与冲突，统一 Manifest；Go 仍由 Gateway 直接执行。

私有 Go 构建收集并冻结目录，启动/候选检查严格对账；nil handler、非法签名/路径/方法、重复、环境漂移拒绝发布。注册包与依赖进入 Go 身份，私有 Bridge 独立；Node-only 继续复用 Gateway。可在同一个可导入 Go 包中使用文件与代码注册，绑定共享原始 package 状态。新增 polyroute routes / routes --json 查看 current 代次的定义来源。

本轮实际读取 CI run 48960624326 的失败日志：Linux 的 scanner 冲突诊断依赖遍历顺序；macOS 两个 Go workspace PoC 把 /var 临时路径与 /private/var 实际路径混用。已用反向枚举回归固定诊断顺序，并统一临时 workspace 的真实路径；没有跳过测试或缩减三平台矩阵。

验收中另修复 prefix 前错误拒绝业务 /api/readyz、build→dev 复用导致同 generation 清单数组顺序不同，以及同包两种入口全局状态分裂。所有问题先确认失败再修复。已完成一次全量本地回归（60 个测试文件、574 个用例）、十包构建/类型/结构及仓库外安装；最终同包绑定改动另通过两项真实进程验收，分支发布后继续运行完整本地与远端检查。独立 npm 安装已验证 Go 代码注册、文件路由共存、routes --json、私有桥、Node-only 更新和 rollback。本轮按计划内联实现与自审，未获得独立代理评审。

规格：[统一路由入口](superpowers/specs/2026-12-12-unified-routing-design.md)。执行步骤：[实现计划](superpowers/plans/2026-12-12-unified-routing.md)。实际最终提交及三平台结论以本分支 PR 为准。

PR #7 首轮远端检查中，Linux/macOS 的 push 与 pull_request 四个任务全部通过。Windows push 在基准计数器采样测试达到外层 10 秒测试超时；该测试的 PowerShell 子进程本身也有 10 秒预算，外层没有给启动/清理留出空间。将测量区间之外的 Windows 系统采样预算设为有界 30 秒，集成测试留出 45 秒；不改变测量区间、吞吐或延迟计算，也不跳过采样断言。该次失败日志来自 run 48967746754，最终结果仍以 PR 最新提交 checks 为准。

## 插件自动发现与原生兼容性（2026-12-12）

CLI 插件可以省略 routes，候选私有进程采集原生路由，Core 完成稳定 ID、HEAD 和跨 Go/Node 所有权检查；输入/快照复核后生成最终不可变 Manifest 与目录。正式启动和 rollback 严格对账，资源按最终代次路径重新初始化。Node-only 更新复用 Gateway，环境漂移、Go shadow、插件改写快照与 ready 失败保留旧代次。

新增真实公网验收覆盖十个精确版本社区插件：cookie/JWT/CORS/Helmet/formbody/multipart/Swagger/UI/autoload/static，包含上传取消、原始 body、文档和资源、显式/合成 OPTIONS、真实本地 TCP 连接清理。详见 [版本及证据](superpowers/specs/2026-12-12-fastify-compatibility-results.md)；外部数据库/Redis、WebSocket 和其他版本没有执行。

独立审查发现的 JSON 序列化钩子绕过和后置 onRoute 路由改写均先补失败回归再修复；路由修复定向复审通过。constraints、可选参数、regex、自定义 methods 和后置 onRoute URL/method 改写当前明确拒绝；经 fixtures 证明后保留 Fastify 原生 OPTIONS *。

本轮清理后 pnpm check:structure（133 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（48 个文件、485 个用例）、pnpm verify:packages、pnpm verify:install 和 git diff --check 全部通过。十包 tarball 在仓库外真实安装后，TS/ReScript/本地插件共享 Go bridge、无手写路由清单的 Static 插件、开发模式 Node-only 资源更新与 rollback 全部通过。本轮未查询远端 CI。

## Go 数据桥实现（2026-12-12）

独立 loopback HTTP 入口与随机业务凭证、显式静态 method/path handler 注册、JSON 客户端、原生 Fastify decorator 和 ReScript 绑定已实现。Go 依赖/资源参与 Gateway identity，公网 registry 保持独立；私有 Gateway 先于插件初始化就绪，候选验收后才激活公网。Node-only 复用、Go 更新、失败保留旧代、崩溃后客户端重连和 rollback 已通过真实进程验收。

本轮先确认失败后补齐配置和传输行为，并修复更新发布期间 Go 编辑被输入刷新漏掉的问题。仓库外安装验收发现并修复 init 缺少 @types/node；同时显式声明应用的 @rescript/runtime，避免依赖包提升。ReScript 的取消绑定经过本地编译器和同一 Node 客户端执行验证。

清理后验证通过：pnpm check:structure（124 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（43 个文件、460 个用例）、pnpm verify:packages、pnpm verify:install。十包真实 tarball 在仓库外安装后，TS/ReScript/本地 Fastify 插件调用同一私有 Go handler，公网未暴露该接口。完整执行记录见 [Go 数据桥计划](superpowers/plans/2026-12-12-go-bridge.md)。本轮为内联自查，没有独立代理评审，也未查询远端 CI。

## 下一阶段开发准备（2026-12-12）

已读取并承接上一轮关于 TS/ReScript 调用 Go、Fastify 原生扩展范围的确认，执行顺序如下：

1. [Go 数据桥](superpowers/plans/2026-12-12-go-bridge.md)：私有 loopback HTTP、独立凭证、共享 Node 客户端与 ReScript 绑定；先解决插件初始化调用 Go 时的启动依赖，再完成更新、恢复和 rollback。
2. [Fastify 路由发现与扩展兼容性](superpowers/plans/2026-12-12-fastify-discovery-compatibility.md)：候选 Node 原生采集路由、Core 所有权校验、最终不可变 Manifest、正式启动对账，以及代表性真实插件 fixtures。

范围以[已确认的设计规格](superpowers/specs/2026-12-11-go-bridge-fastify-extensions-design.md)为准。Node HTTP 扩展采用 Fastify 原生机制；普通 npm 库仍直接运行在 Node 中。两项验收后再安排性能优化。

准备工作使用独立工作区 E:/CodexTrees/polyroute-go-bridge-20261212/polyroute，分支 codex/go-bridge-fastify-20261212；从已拉取的 origin/main 36a7a63 起步，带入上一轮设计提交。本轮没有修改运行时代码。原始主目录中未提交的 control.go 修改未带入该分支。

在该工作区重新执行的基线检查：pnpm install --frozen-lockfile、pnpm check:structure（113 个代码文件）、pnpm build、pnpm typecheck、pnpm test（37 个文件、409 个用例）、pnpm verify:packages 和 pnpm verify:install 均通过。十包真实 tarball 在仓库外安装后，CLI init/build/start 通过同一公网端口提供 TS、ReScript 和 Go 路由。实现计划中的新增验收尚未执行；不能将基线测试视为新功能已通过验收。

## 已实现

| 模块 | 当前能力 | 验证范围 |
| --- | --- | --- |
| 十个 workspace 包 | 保留原定包名、公开入口与分层依赖 | 本地构建、类型检查与包文件清单检查 |
| Core 与路由发现 | 路径规范化、稳定 Route ID、冲突拒绝、Descriptor / Manifest 分离 | 单元测试及跨语言路由一致性测试 |
| TypeScript / ReScript | 项目本地编译器、实际输出映射、ReScript 唯一模块名方案 | 编译适配器与记录的 PoC 回归 |
| Go 入口与应用 Gateway | 稳定入口转发到私有应用 Gateway；Gateway 匹配并执行 Go routes，未命中交 Fastify；Node 404 不回退；Node miss 使用每请求 challenge | 真实公开端口切流、旧请求排空、来源认证、Go 构建、Fastify fallback、PathValue、Allow 合并、伪造 miss marker 拒绝回归 |
| Go Gateway 方法处理 | 无显式 Go/Node OPTIONS handler 且路径有可用 methods 时合成 204 和合并 Allow；显式 handler 优先，无路由仍 404 | Gateway 公网集成覆盖 Go-only、混合、Node-only、显式 OPTIONS、伪造 miss marker 与无路由 |
| Go Gateway middleware | 标准 net/http 链统一处理 Go/Fastify；认证、headers/cookies、短路、redirect、path/method rewrite；探针独立 | 真实 Go/Fastify HTTP、顺序与 unwind、流式接口/FlushError、超限未结束 chunked body、deadline/取消、危险 rewrite、vendor/workspace、更新失败和 rollback |
| Node Runtime | Fastify 原生选 Node/application/plugin routes；可嵌入 app.register(polyroute)，支持原生 scope、hooks、decorators、CJS/ESM | Node/plugin tests、真实 Autoload _id 与 Static fixture、Host Fastify 挂载测试 |
| CLI | init / build / start / dev / rollback；插件声明、资源快照/指纹/watch、子进程与 readiness 传递 | CLI 黑盒测试，包括 Static 资源更新、Node-only 复用 Gateway、rollback 旧资源 |
| 开发输入跟踪 | 区分手写 JS 与编译输出；跟踪实际编译输入、JS 依赖和资源删除／恢复 | 输入指纹及编译适配器回归 |
| 更新与回滚事务 | 当前／上一代单文件原子提交；失败 Go 切换精确恢复指针；发布通知与实际进程状态一致 | 指针故障注入、代次事务与运行通知回归 |
| 构建管线加固 | routesDir 范围扫描、ReScript 实际编译范围检查、独立 Go staging、CommonJS 依赖、Gateway limits | scanner/compiler 回归、并行 Go 编译与失败恢复、Go/Node body/deadline HTTP 测试 |
| 初始化与安装 | init 生成本地编译器依赖和 CLI scripts；真实十包 tarball 可独立安装 | 仓库外 npm install、公开 API、init/build/start 和三语言 HTTP |
| 目录规范 | 源码与测试按功能归类；代码文件名使用功能目录而非连字符 | pnpm check:structure，实际文件数见对应轮次验收记录 |
| CI 配置 | push / pull_request / workflow_dispatch；Windows、Linux、macOS 三平台 | 远端结果以 GitHub Actions 实际运行记录为准 |

## Go Gateway middleware

遵循 Fastify 的“Make the simple things simple, and the complex things possible.”：单 Go route 直接使用 net/http handler；只有需要跨 Go/Fastify 统一策略时才组合标准 net/http middleware。gateway.middleware 已实现，配置按顺序列出 package 和 function，由 Go 编译器校验 func(http.Handler) http.Handler。

实际 Go 依赖、embed、module/workspace 元数据和 vendor 修改参与 Gateway identity；Go route registry 保持自己的职责。构建保留 Go 自动或显式 vendor 模式，其余使用 readonly；不改写 go.mod/go.work。middleware/helper 更新重建 Gateway，Node-only 更新复用 Gateway，构建失败继续服务上一代，rollback 恢复旧策略。实现与边界见 docs/superpowers/specs/2026-12-11-go-gateway-middleware-design.md，执行记录见 docs/superpowers/plans/2026-12-11-gateway-middleware.md。

全仓验收遇到一次 Windows 目录发布 EPERM；补充故障注入复现后，为原子目录重命名加入有上限的共享/权限错误重试，持续失败仍保留旧指针并清理 staging。复审发现的原始 body-limiter writer、vendor 模式和 FlushError 传递问题均先通过回归复现，再修正。

## 本地验证

在 Windows 工作区执行：

- pnpm check:structure：通过。
- pnpm clean 与 pnpm build：十个包从清理后的输出重新构建，通过。
- pnpm typecheck：通过。
- pnpm --workspace-concurrency=1 -r test：37 个测试文件、409 个用例通过（顺序执行，避免 ReScript 实时编译争抢超时）。
- pnpm verify:packages：检查十包名称、入口、类型声明、CLI shebang、Go 模板、ReScript bindings 和排除文件。
- pnpm verify:install：十包真实 pnpm pack、仓库外 npm install、workspace 引用转换、公开入口、本地编译器和 init/build/start 三语言 HTTP；通过。不执行 npm publish。

## GitHub CI 历史核查记录

本节保留此前提交的核查记录，不代表 0.2.0-preview.0 分支结果。本轮盘点使用的 main 基线 run 49082038750 已通过三平台；本轮两个开发分支均未执行新的远端 CI，实际验收平台见各自版本记录。

构建管线加固与 Fastify 原生插件集成已通过 [PR #3](https://github.com/NexusMC-CN/polyroute/pull/3) 于 2026-12-11 19:20（Asia/Shanghai）合入 main，合并提交为 fc4c098。2026-12-12 拉取 origin/main 后确认，[PR #4](https://github.com/NexusMC-CN/polyroute/pull/4) 的自动 OPTIONS、Node router-miss challenge 与 Go Gateway middleware 已进入 main，合并提交为 36a7a63。

此前 middleware 实现由 PR #4 交付；按用户要求仅执行本地测试和安装验收，没有查询该次更新的远端 CI。本轮准备也没有重新查询远端 CI。下列远端运行记录为此前已经核查的历史证据。

[已核查的 OPTIONS 代码 push 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48783238274)对应 fa264ff。Windows、Linux、macOS 三个平台均在启动前失败，steps 数组均为空；三个 check run 的 GitHub annotation 均明确指出账号付款失败或支出上限限制。后续[PR #4 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48784549322)对应 2959333，三个任务同样因该账号限制在执行前失败，均为 0 steps。macOS 已结束，不能再记为排队，也不能把未执行步骤记作测试通过。

目录规范、代次事务修复与自动 CI 配置已通过 [PR #1](https://github.com/NexusMC-CN/polyroute/pull/1) 合并到 main。push 与 pull_request 都实际创建了三平台 CI 运行。

[首轮 PR 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48717894523)的 Windows、Linux、macOS 任务均在启动前失败，steps 数组为空。GitHub 注释明确指出账号最近付款失败或支出上限需要提高；这不能被记为构建失败或测试失败的证据。仓库本身的 Actions 权限已开启。

需要仓库所属账号在 Billing & plans 处理付款状态／Actions 支出限额后重新运行 CI。远端三平台验收仍未完成，不以本地 Windows 结果替代。

## 下一批工作

| 优先级 | 工作 | 尚缺内容 |
| --- | --- | --- |
| 已完成 | Go 数据桥 | 私有 handler、共享客户端、绑定、启动依赖及更新/回滚完成本地验收；详见本轮实现记录 |
| 已完成 | 插件路由自动发现 | 候选采集、Core 校验、最终目录/Manifest 冻结、启动一致性与更新/回滚完成本地验收 |
| 后续 | 性能基线与优化 | 两项功能验收后，再按实际测量安排；本轮未做性能结果承诺 |
| 扩展 | 更多社区插件 | 原生 register、CJS/ESM、prefix、继承/关闭生命周期、autoload/static 已验证；新插件按自身依赖扩充 fixtures |
| 扩展 | 高级构建追溯 | 静态 ESM/CommonJS 与显式插件资源已收集；计算引用和任意 fs 读取不自动推断，完整 Descriptor 调试落盘可另行扩展 |
| 发布前 | npm 发布流程 | 真实 tarball 安装已通过；许可证、公开发布元数据、版本与发布顺序、registry 权限仍需正式发布决策 |
| 验收 | 三平台 CI | 等待实际运行结果，并修复平台差异；本地 Windows 通过不能替代 Linux / macOS 证据 |

当前 Go 文件路由支持末尾命名 catch-all，optional 和 regex 仍不支持；Fastify 插件可声明原生 wildcard。公开 SSE/WebSocket、原生 cgo 与正常 Go 更新的持续服务边界分别见 [streaming](streaming.md)、[cgo](cgo.md) 和 [runtime](runtime.md)。Bridge 流式调用另立里程碑；长连接状态迁移、数据库回滚和任意跨运行时插件依赖不作框架保证。

# PolyRoute 开发进度

更新日期：2026-12-11。当前为 0.1.0-preview.0 开发预览阶段，Fastify 原生插件、构建管线加固与独立 tarball 安装已完成本地验收；远端 CI 和 npm 发布尚未完成。

## 已实现

| 模块 | 当前能力 | 验证范围 |
| --- | --- | --- |
| 十个 workspace 包 | 保留原定包名、公开入口与分层依赖 | 本地构建、类型检查与包文件清单检查 |
| Core 与路由发现 | 路径规范化、稳定 Route ID、冲突拒绝、Descriptor / Manifest 分离 | 单元测试及跨语言路由一致性测试 |
| TypeScript / ReScript | 项目本地编译器、实际输出映射、ReScript 唯一模块名方案 | 编译适配器与记录的 PoC 回归 |
| Go Gateway | 唯一公网入口，只匹配并执行 Go routes；未命中交 Fastify；Node 404 不回退；Node miss 使用每请求 challenge | Go 构建、Fastify fallback、PathValue、Allow 合并、伪造 miss marker 拒绝回归 |
| Go Gateway 方法处理 | 无显式 Go/Node OPTIONS handler 且路径有可用 methods 时合成 204 和合并 Allow；显式 handler 优先，无路由仍 404 | Gateway 公网集成覆盖 Go-only、混合、Node-only、显式 OPTIONS、伪造 miss marker 与无路由 |
| Node Runtime | Fastify 原生选 Node/application/plugin routes；可嵌入 app.register(polyroute)，支持原生 scope、hooks、decorators、CJS/ESM | Node/plugin tests、真实 Autoload _id 与 Static fixture、Host Fastify 挂载测试 |
| CLI | init / build / start / dev / rollback；插件声明、资源快照/指纹/watch、子进程与 readiness 传递 | CLI 黑盒测试，包括 Static 资源更新、Node-only 复用 Gateway、rollback 旧资源 |
| 开发输入跟踪 | 区分手写 JS 与编译输出；跟踪实际编译输入、JS 依赖和资源删除／恢复 | 输入指纹及编译适配器回归 |
| 更新与回滚事务 | 当前／上一代单文件原子提交；失败 Go 切换精确恢复指针；发布通知与实际进程状态一致 | 指针故障注入、代次事务与运行通知回归 |
| 构建管线加固 | routesDir 范围扫描、ReScript 实际编译范围检查、独立 Go staging、CommonJS 依赖、Gateway limits | scanner/compiler 回归、并行 Go 编译与失败恢复、Go/Node body/deadline HTTP 测试 |
| 初始化与安装 | init 生成本地编译器依赖和 CLI scripts；真实十包 tarball 可独立安装 | 仓库外 npm install、公开 API、init/build/start 和三语言 HTTP |
| 目录规范 | 源码与测试按功能归类；代码文件名使用功能目录而非连字符 | pnpm check:structure，当前检查 107 个代码文件 |
| CI 配置 | push / pull_request / workflow_dispatch；Windows、Linux、macOS 三平台 | 远端结果以 GitHub Actions 实际运行记录为准 |

## 后续 Go Gateway middleware 设计

遵循 Fastify 的“Make the simple things simple, and the complex things possible.”：单 Go route 直接使用 net/http handler；只有需要跨 Go/Fastify 统一策略时才组合标准 net/http middleware。设计提案位于 docs/superpowers/specs/2026-12-11-go-gateway-middleware-design.md，等待用户审阅后再实施。Go 设计原则已记录在 AGENTS.md 和用户级 polyroute-design-principles skill。

## 本地验证

在 Windows 工作区执行：

- pnpm check:structure：通过。
- pnpm clean 与 pnpm build：十个包从清理后的输出重新构建，通过。
- pnpm typecheck：通过。
- pnpm --workspace-concurrency=1 -r test：33 个测试文件、383 个用例通过（顺序执行，避免 ReScript 实时编译争抢超时）。
- pnpm verify:packages：检查十包名称、入口、类型声明、CLI shebang、Go 模板、ReScript bindings 和排除文件。
- pnpm verify:install：十包真实 pnpm pack、仓库外 npm install、workspace 引用转换、公开入口、本地编译器和 init/build/start 三语言 HTTP；通过。不执行 npm publish。

## GitHub CI 实际状态

构建管线加固与 Fastify 原生插件集成已通过 [PR #3](https://github.com/NexusMC-CN/polyroute/pull/3) 于 2026-12-11 19:20（Asia/Shanghai）合入 main，合并提交为 fc4c098。后续自动 OPTIONS、Node router-miss challenge 与 Go Gateway middleware 设计继续使用原分支 codex/routes-staging-fastify-plugins-20261211，由[草稿 PR #4](https://github.com/NexusMC-CN/polyroute/pull/4) 交付。

[已核查的 OPTIONS 代码 push 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48783238274)对应 fa264ff。Windows、Linux、macOS 三个平台均在启动前失败，steps 数组均为空；三个 check run 的 GitHub annotation 均明确指出账号付款失败或支出上限限制。后续[PR #4 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48784549322)对应 2959333，三个任务同样因该账号限制在执行前失败，均为 0 steps。macOS 已结束，不能再记为排队，也不能把未执行步骤记作测试通过。

目录规范、代次事务修复与自动 CI 配置已通过 [PR #1](https://github.com/NexusMC-CN/polyroute/pull/1) 合并到 main。push 与 pull_request 都实际创建了三平台 CI 运行。

[首轮 PR 运行](https://github.com/NexusMC-CN/polyroute/actions/runs/48717894523)的 Windows、Linux、macOS 任务均在启动前失败，steps 数组为空。GitHub 注释明确指出账号最近付款失败或支出上限需要提高；这不能被记为构建失败或测试失败的证据。仓库本身的 Actions 权限已开启。

需要仓库所属账号在 Billing & plans 处理付款状态／Actions 支出限额后重新运行 CI。远端三平台验收仍未完成，不以本地 Windows 结果替代。

## 下一批工作

| 优先级 | 工作 | 尚缺内容 |
| --- | --- | --- |
| 扩展 | 更多社区插件 | 原生 register、CJS/ESM、prefix、继承/关闭生命周期、autoload/static 已验证；新插件按自身依赖扩充 fixtures |
| 扩展 | 高级构建追溯 | 静态 ESM/CommonJS 与显式插件资源已收集；计算引用和任意 fs 读取不自动推断，完整 Descriptor 调试落盘可另行扩展 |
| 发布前 | npm 发布流程 | 真实 tarball 安装已通过；许可证、公开发布元数据、版本与发布顺序、registry 权限仍需正式发布决策 |
| 验收 | 三平台 CI | 等待实际运行结果，并修复平台差异；本地 Windows 通过不能替代 Linux / macOS 证据 |

Go 源码路由目录不支持 catch-all、optional 或 regex；Fastify 插件可声明原生 wildcard。cgo、WebSocket、Go 无停机更新和跨运行时插件依赖仍不在预览范围。

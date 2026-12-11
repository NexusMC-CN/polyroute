# PolyRoute 开发进度

更新日期：2026-12-11。当前为 0.1.0-preview.0 开发预览阶段，尚未完成 npm 发布验收。

## 已实现

| 模块 | 当前能力 | 验证范围 |
| --- | --- | --- |
| 十个 workspace 包 | 保留原定包名、公开入口与分层依赖 | 本地构建、类型检查与包文件清单检查 |
| Core 与路由发现 | 路径规范化、稳定 Route ID、冲突拒绝、Descriptor / Manifest 分离 | 单元测试及跨语言路由一致性测试 |
| TypeScript / ReScript | 项目本地编译器、实际输出映射、ReScript 唯一模块名方案 | 编译适配器与记录的 PoC 回归 |
| Go Gateway | 原生 Go Handler、合法 package 映射、internal / embed、公开路由选择 | Go 构建、PoC、真实 HTTP 回归 |
| Node Runtime | Fastify 路由、身份和参数校验、私有健康与控制协议 | Runtime、插件与路由语义测试 |
| CLI | init / build / start / dev / rollback、子进程管理与就绪检查 | CLI 黑盒测试，包括开发更新和运行中回滚 |
| 开发输入跟踪 | 区分手写 JS 与编译输出；跟踪实际编译输入、JS 依赖和资源删除／恢复 | 输入指纹及编译适配器回归 |
| 更新与回滚事务 | 当前／上一代单文件原子提交；失败 Go 切换精确恢复指针；发布通知与实际进程状态一致 | 指针故障注入、代次事务与运行通知回归 |
| 目录规范 | 69 个文件迁移到功能目录；测试按功能归类；代码文件名去除连字符 | pnpm check:structure，当前检查 95 个代码文件 |
| CI 配置 | push / pull_request / workflow_dispatch；Windows、Linux、macOS 三平台 | 远端结果以 GitHub Actions 实际运行记录为准 |

## 本地验证

在 Windows 工作区执行：

- pnpm check:structure：通过。
- pnpm clean 与 pnpm build：十个包从清理后的输出重新构建，通过。
- pnpm typecheck：通过。
- pnpm -r --no-bail test：26 个测试文件、311 个用例通过。
- pnpm verify:packages：检查十个 npm 包的名称、入口、类型声明、CLI shebang、Go 模板、ReScript bindings 和排除文件；这是 npm pack dry-run，不是独立安装验收。

## 下一批工作

| 优先级 | 工作 | 尚缺内容 |
| --- | --- | --- |
| P1 | 用户插件配置 | Runtime 支持插件，但 CLI 配置、模块加载及 Node 子进程传参尚未打通 |
| P1 | init 开箱即用 | 最小配置和三语言示例已生成；仍需补编译器依赖与 dev/build/start 脚本、独立新项目安装验收 |
| P1 | 资源与构建追溯 | 当前收集静态相对模块和字面量 new URL 资源；复杂动态依赖的声明／拒绝策略、Descriptor 落盘仍需完善 |
| 发布前 | npm 发布流程 | 包元数据、许可证、版本联动、发布顺序，以及真实 tarball 在独立项目安装使用 |
| 验收 | 三平台 CI | 等待实际运行结果，并修复平台差异；本地 Windows 通过不能替代 Linux / macOS 证据 |

catch-all、cgo、WebSocket、Go 无停机更新和跨运行时插件继续处于预览范围之外。

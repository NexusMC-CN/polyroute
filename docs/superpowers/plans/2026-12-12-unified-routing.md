# 统一路由与跨平台 CI 实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 逐任务实现，先失败测试、最小实现、规格与质量审查。用户已授权执行完整计划并提交草稿 PR。

**目标：** 补齐 Go 原生路由注册、可配置文件扫描和路由查看，修复 Linux/macOS CI。

**架构：** 两种定义方式共用 Core/Manifest。Go 私有构建收集并冻结注册目录，Gateway 绑定与对账；Node 保持原生 Fastify。扫描配置和 CLI 使用既有构建、更新与回滚。

**技术栈：** TypeScript、Go net/http、Fastify、Vitest、pnpm、GitHub Actions。

## Task 1: 跨平台失败根因修复

文件：autoload route scanner/test；go PoC mapping/test 和 IPC transport test/support。
- [ ] 从 CI run 48960624326 保存失败证据，复现顺序差异与符号链接工作目录。
- [ ] 先用顺序交换输入、真实 symlink 临时 workspace 建失败回归；命令 `pnpm exec vitest run packages/autoload/test/route/scan.test.ts packages/go/test/poc/mapping.test.ts packages/go/test/poc/bridge/transport.test.ts`。
- [ ] 修复诊断/测试的顺序依赖，Go workspace 统一真实路径，保留 module 元数据。
- [ ] 重跑目标测试，记录输出；不修改 workflows 以掩盖失败。

## Task 2: Go 注册收集与 Gateway 冻结绑定

文件：go/src/route/registration.ts（新），go/templates/gateway/registration.go（新），gateway/generate.ts、go/src/index.ts、go/test/route/registration.test.ts（新）。
- [ ] 写真实 Go 注册 fixture，函数 `RegisterRoutes(r interface { Handle(string, string, http.Handler) })`，注册动态参数及 middleware 包装 handler。先运行测试，确认当前缺失功能失败。
- [ ] 导出 GoRouteRegistration（package/function）；discoverGoRoutes(projectRoot, registrations, options?) 返回 {routes, digest}。routes 使用 Core 的 Go RuntimeRoute（id/source/path/method/handlerKey/language/runtime）；source 为 package#function，不伪造 sourcePath 包映射。options 含 namespace/goModuleDir/goFlags。
- [ ] BuildGatewayOptions 与 GatewayIdentityOptions 接受 registrations 和注册 catalog；生成私有 collector 与 Gateway 绑定，使用相同稳定 handlerKey，完整目录启动对账。Go code 使用标准 handler，支持闭包；拒绝非法、重复、nil，限制并记录注册执行失败/超时。
- [ ] 追踪注册依赖/internal/embed，源码前后校验，不改模块；目录与源码进入 identity，Node-only 不调用 collector。目标命令 `pnpm exec vitest run packages/go/test/route/registration.test.ts`。
- [ ] 提交本任务拥有文件，报告类型和接口供 CLI 集成。

## Task 3: 文件扫描、构建集成与路由查看

文件：cli/config、build、command、core runtime manifest 的可选来源字段、autoload route scan（协调 Task 1）；对应 cli/config、command、build 测试；README。
- [ ] 测试 routing.filesystem=false 在不存在路由目录时可构建，prefix/exclude 生效，旧配置保留，冲突设置拒绝；先跑目标失败测试。
- [ ] 新 config 归一化，通过统一发现函数将 Go 注册结果和文件扫描合并，用 Core 完整校验，再运行原构建。注册身份只参与 Go 指纹，Node 修改不能触发 Go 构建。
- [ ] 编写混合 Go/TS/Fastify 真实构建、请求、冲突、更新/回滚验收，确认注册漂移拒绝启动并保留旧服务。
- [ ] `polyroute routes --json` 从已冻结 Manifest 输出方法、路径、语言、定义来源和源码；普通输出为可读表格。单一入口无需重复配置。
- [ ] README 更新准确示例与三种模式，修复旧“插件必须重复声明”描述。

## Task 4: 审查、完整验证与 PR

- [ ] 独立规格/代码质量审查，修复重要问题并复审。
- [ ] 执行 `pnpm check:structure`、`pnpm -r build`、`pnpm -r typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install`、`git diff --check`。
- [ ] 提交并推送 codex/routing-and-ci-20261212，创建 main 草稿 PR，附具体行为、验证与限制。
- [ ] 检查该提交三平台 CI，修复新发现直至通过；记录实际远端结果并关联 PR。

# Fastify 原生路由与插件集成实现计划

> 本计划按 specs/2026-12-11-fastify-native-routing-design.md 执行。所有行为变更先写失败测试并确认失败，再实现。

**目标：** Gateway 只执行 Go 路由并把其余请求交给 Fastify；原生 Fastify 插件、autoload/static 和不可变资源代次可正常工作。

**架构：** Core 检查路径与跨 Runtime 所有权；Go Gateway 只匹配 Go；Fastify 原生匹配 Node 路由。插件使用 instance.register，插件路由静态声明于 Manifest，include 文件快照到 Node generation。

**技术栈：** TypeScript、Fastify 5、Vitest、Go net/http、pnpm workspace、@fastify/autoload、@fastify/static。

## 文件职责

- packages/core/src/route/path.ts、conflict.ts：Fastify pattern、_id 目录与跨 Runtime 冲突。
- packages/autoload/src/route/scan.ts：_id 映射 :id，保留 [id] 别名。
- packages/go/templates/gateway/main.go：Go-only matcher、Node fallback、405/Allow 合并。
- packages/plugin/src/plugin/index.ts、packages/node/src/runtime/create.ts：原生 Fastify plugin 加载与 route declaration 校验。
- packages/cli/src/config/index.ts、packages/cli/src/build/app.ts、artifact.ts：插件 options/include 指纹、watch 和 generation 快照。
- packages/cli/src/runtime/node.ts、supervisor.ts：将 generation plugin 描述传给 Node Runtime。
- packages/*/test：按 route、plugin、gateway、generation 职责增加回归。

## 任务 1：路由契约

1. 先写 core 失败测试：_id 映射、Fastify wildcard、GET/HEAD 有效方法、Node static 覆盖 Go param 的跨 Runtime 冲突、Go static 优先、Node wildcard fallback 共存。
2. 运行 core 测试确认因缺少 pattern 和跨 Runtime 规则失败。
3. 扩展解析、路径交集与有效方法判断；重跑 core 和 autoload scanner 测试。
4. 确认 Go 既有 :id 语法及 PathValue 测试仍通过。

## 任务 2：Gateway 路由分流

1. 先写 Gateway 集成测试：只匹配 Go route；非 Go 请求交 Fastify；Node 404 不回退 Go；同方法 Node static/Go param 组合在发布前失败。
2. 运行测试确认当前 Gateway 双重匹配并拦截 Fastify 插件路由。
3. Gateway runtime state 只建 Go route table；Go 命中才执行 Handler，其余请求原样代理，不发送 Node expected Route ID/params。
4. 对 Node 404/405 合并 Go Allow methods；验证 HEAD、OPTIONS、坏编码、Go Handler 错误不 fallback。

## 任务 3：原生 Fastify plugins

1. 添加失败测试覆盖 CommonJS default、ESM default/named、callback/async、fastify-plugin metadata、dependency 和 encapsulation。
2. 将自定义 register(context) 改成 Fastify plugin 描述并调用 instance.register；保留 Node token/path 安全 hook。
3. onRoute 收集实际插件 routes；按 method/path 对账 Manifest 声明；未声明、漏注册或重复 route 拒绝 readiness。
4. CLI 将 plugins、options、routes 传给 Node Runtime；插件和 options 变化进入 nodeArtifactId。

## 任务 4：autoload/static 和不可变资源

1. 将 @fastify/autoload、@fastify/static 作为 Node package 开发依赖；写真实临时项目 fixture。
2. autoload fixture 使用 routeParams:true、_id、CJS/ESM 子路由及显式 declarations；static fixture 使用 wildcard、GET/HEAD、MIME、missing file 和 unsafe path。
3. include 映射将 dir/root 下文件复制到 generation 并重写 plugin option path；文件列表与摘要进入 fingerprint/watcher。
4. 验证经 Gateway 公网端口访问；改 route 文件或静态资源只触发 Node 更新；rollback 还原旧静态内容；Gateway executable 与 Go registry 不变。

## 任务 5：文档与验证

1. 更新 README、AGENTS.md 和插件文档；说明 _id、wildcard、include 快照及兼容边界。
2. 运行受影响 package tests，再运行 pnpm test、pnpm typecheck、pnpm build、pnpm check:structure、pnpm verify:packages。
3. 运行 git diff --check；提交并推送分支，让 GitHub Actions 执行 CI，报告具体运行结果。

## 计划自检

- Gateway 不再选择 Node Route ID；Node 404 不回退 Go。
- Go method mismatch 给 Fastify 处理机会；最终 Allow 包含 Go 与 Node methods。
- @fastify/static wildcard 可以作较宽泛 fallback，Go 更具体 route 仍优先。
- npm 插件仍由用户 lockfile/node_modules 提供；只有显式 include 的用户文件进入 generation。
- Go 最低版本 1.26 不变，继续使用现有 matcher。

## 执行结果（2026-12-11）

五项任务已实现并完成本地验收：原生 Fastify 注册、Go-only Gateway、静态路由声明、Autoload/Static 资源快照、Node-only 更新和 rollback，以及宿主作用域、嵌套 prefix 与 onClose。补充回归覆盖 Node 原生 package exports/import conditions。本阶段完整验证为 33 个文件、382 个用例通过，并通过十包构建、类型检查、结构检查、打包清单和仓库外真实 tarball 安装。代码已通过 PR #3 合入 main，合并提交为 fc4c098（2026-12-11）；后续回归和远端 CI 账号限制见 docs/progress.md。

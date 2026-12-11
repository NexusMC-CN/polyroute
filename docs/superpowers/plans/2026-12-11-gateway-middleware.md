# Go Gateway Middleware 实现计划

> 面向 AI 代理的工作者：用户已授权实施既有 middleware 设计，并要求本地测试、更新现有 PR，不再检查远端 CI。使用逐任务执行和测试驱动验证；继续现有隔离 worktree 和分支。

**目标：** 通过 gateway.middleware 声明标准 Go middleware，统一作用于 Go/Fastify 请求，支持安全 path rewrite、不可变代次、开发更新和回滚。

**架构：** 配置校验与 Go package 检查先于 staging；Go 工具链解析完整依赖，middleware 内容和顺序进入 Gateway identity，Go route registry 不受影响。Gateway 在 ingress 限制内组合 middleware，链尾按最终 method/path 分流，外层过滤保留响应头并保留标准可选接口。探针和控制监听独立。

**技术栈：** TypeScript、Go net/http、Fastify 5、Vitest、pnpm。

## 全局约束

- 配置项为 { package: string, function: string }，函数签名为 func(http.Handler) http.Handler，首项为最外层。
- 不改写 go.mod/go.work；不引入 SDK、DSL 或动态 Go 装载；保持十包公开入口。
- 先验证原始 URL，再执行 middleware，再校验最终 URL；拒绝跨主机、query 改写、保留路径和非法编码。
- Go 只选择 Go route；Fastify 选择 Node route；应用错误不触发其他语言回退。
- Node-only 更新不重建 Gateway；middleware 更新改变 Gateway identity，失败保持上一代。

## 任务 1：配置、构建依赖与身份

文件：packages/go/src/gateway/middleware.ts、module.ts、generate.ts、index.ts；packages/cli/src/config/index.ts；对应 config 和 middleware tests。

- [x] 测试合法配置被保留，非法 import path/未导出函数/非数组均在写入前拒绝。
- [x] 测试 middleware/helper/embed/order 改变 Gateway identity，但 goRegistryId 保持不变；无关 Node 文件不改变 Gateway。
- [x] 运行 pnpm --filter @nexusmc/polyroute-cli exec vitest run test/config/index.test.ts，确认 middleware 当前被丢弃导致失败。
- [x] 实现 GatewayOptions、Go package 解析与完整依赖指纹、internal 可见性规划、保留 vendor 的只读构建策略和生成注册链。
- [x] 验证不合法配置、不可解析 package 和错误签名保持 module 文件不变，并清理本次 staging；运行 Go middleware 与 CLI config 定向测试。

配置示例：

    gateway: { middleware: [{ package: 'example.com/shop/internal/policy', function: 'Authenticate' }] }

## 任务 2：请求链与安全边界

文件：packages/go/templates/gateway/middleware.go、main.go、registry.go；packages/go/test/gateway/middleware.integration.test.ts。

- [x] 先编译真实 fixture，断言未认证 Go/Node 请求均为 401；确认当前 middleware 被忽略时失败。
- [x] 实现一次性组合、入口 body/deadline、请求状态快照、最终 path/method 校验和重新匹配。
- [x] 公网集成覆盖顺序、headers/cookies、短路、redirect、Go/Node rewrite、query/body/params、坏编码/保留路径、伪造私有头、streaming 与 deadline。
- [x] 过滤 Go/Node/middleware 的保留响应头，保留 Flusher、Hijacker、Pusher 和 ResponseController 使用方式。
- [x] 运行 pnpm --filter @nexusmc/polyroute-go test，验证现有 Gateway 行为和新链路。

## 任务 3：开发更新、失败和交付

文件：packages/cli/test/command/middleware.test.ts、README.md、docs/progress.md、middleware 规格和本计划。

- [x] 真实 CLI fixture 先验证配置 middleware 的 HTTP 拒绝；测试 Node-only 编辑不重启 Gateway，middleware/helper 编辑重建 Gateway，失败保持 active generation，rollback 恢复旧策略。
- [x] 完善上述测试暴露的构建/输入跟踪边界；不对不相关功能重构。
- [x] 更新规格为已实现并说明标准 middleware 使用方法、资源和 rewrite 约定。
- [x] 运行 pnpm check:structure、pnpm clean、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install、git diff --check。
- [x] 审查全部差异并更新原 PR；不查询远端 CI 结果。

## 验收与复核（2026-12-11）

全部本地命令通过：pnpm check:structure（113 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（37 个文件、409 个用例）、pnpm verify:packages、pnpm verify:install 和 git diff --check。十包真实 tarball 在仓库外安装并通过 init/build/start 三语言 HTTP 验收。

配置丢弃、未执行认证、依赖指纹和错误签名先验证失败，再实现通过。Windows 目录发布 EPERM 经故障注入复现后补充有上限的原子重命名重试，持续失败和永久错误均保留旧指针。初审发现入口 body limiter writer、vendor 模式和 FlushError 传递问题；新增回归逐项重现，修复后的 13 个中间件构建/HTTP 测试通过，定向复核三项均为 ADDRESSED，未发现新的阻塞问题。

实现与文档继续提交到原分支并更新 PR #4；按用户要求不查询本次远端 CI。

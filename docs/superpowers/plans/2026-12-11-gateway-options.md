# Gateway OPTIONS 实现计划

> 面向 AI 代理的工作者：用户已授权实施自动 OPTIONS。按测试驱动开发先观察测试失败，再实现；提交前运行全仓验证。

**目标：** 对具备 route methods、但没有显式 Go/Fastify OPTIONS handler 的路径返回 204 与合并后的 Allow。

**架构：** Go Gateway 保留唯一公网入口并只选择 Go route；Node route 由 Fastify 原生选择。显式 Go handler 优先；未命中 Go 的请求先交给 Fastify。Fastify 明确处理、正常错误和无 route 的 404 均原样保留；只有 router miss 且存在有效 methods 才合成 OPTIONS。

**技术栈：** Go 1.26、net/http、Fastify 5、Vitest、pnpm。

---

## 文件职责

- packages/go/templates/gateway/main.go：Go route method dispatch、公共 Gateway 与跨 Runtime Allow 合并。
- packages/go/test/gateway/fallback.integration.test.ts：实际 Go Gateway、Node HTTP fixture 和同一公网端口的集成行为。
- docs/superpowers/specs/2026-12-11-fastify-native-routing-design.md：跨 Runtime OPTIONS 所有权。

## 任务 1：自动 OPTIONS 对外行为

- [x] 在 fallback 集成测试加入 Go-only GET route 的 OPTIONS，断言 204、Allow: GET, HEAD, OPTIONS 和空 body。
- [x] 加入 Go 与 Node 有效方法并存但都没处理 OPTIONS 的路径，断言合并后的 Allow 和 204。
- [x] 加入 Node-only GET route 的 router miss，断言 Fastify Allow 纳入 OPTIONS。
- [x] 保留无 route OPTIONS 的 404、Node 显式 OPTIONS response，以及显式 Go OPTIONS handler 优先行为；Node miss challenge 防止业务 handler 伪造 router miss marker。
- [x] 执行定向 Gateway 集成测试确认预期失败，再用 Go Gateway 自动应答/Node miss 转换实现通过。

## 实测

pnpm --filter @nexusmc/polyroute-go test -- test/gateway/fallback.integration.test.ts 通过，1 个集成用例覆盖 Go-only、Go/Node 混合、Node-only、显式 Node OPTIONS 和无匹配路由。

## 任务 2：将跨 Runtime Go middleware 保存为待审阅设计

- [x] 记录标准 net/http middleware composition、共享 request boundary、选择与执行顺序。
- [x] 记录明确 path rewrite、二次严格校验、私有 header 和 immutable Gateway artifact 规则。
- [x] 暂缓 middleware 实现，待用户审阅其设计规格。

## 收尾验收（2026-12-11）

在原分支重新执行 pnpm check:structure、pnpm clean、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install 和 git diff --check，全部通过。全仓测试为 33 个文件、383 个用例；十包真实 tarball 在仓库外完成安装，init/build/start 通过同一公开端口提供 TypeScript、ReScript 和 Go 响应。

PR #3 已合入 main，本计划的自动 OPTIONS、安全 challenge 和 middleware 由同一开发分支的[草稿 PR #4](https://github.com/NexusMC-CN/polyroute/pull/4) 交付。OPTIONS 阶段先保存 middleware 设计，后续经用户授权完成实现与本地验收，见 2026-12-11-gateway-middleware.md；远端三平台 CI 的历史账号限制记录于 docs/progress.md。

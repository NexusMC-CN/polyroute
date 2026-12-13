# Node 项目快照实现计划

> **面向 AI 代理的工作者：** 使用 executing-plans 按任务推进，逐项记录规格、实现与验证结果。

**目标：** 修复 CI，并通过完整项目快照支持 Node 原生 npm 依赖、动态模块路径与运行时资源。

**架构：** generation 的 node/project/ 保存应用文件树。Node 自己加载 npm 包；框架只负责完整快照、指纹、验证和回滚。

**技术栈：** Node 24、TypeScript、Go 1.26、Vitest、pnpm。

## 任务 1：修复代理测试的平台假设

- [x] 阅读两次 macOS CI 的 bind 错误，修复 Go 代理与 Node 公网测试中对 127.0.0.2 的依赖。
- [x] 在 packages/go/test/gateway/proxy.test.ts 中使用测试入口的固定 RemoteAddr，保留 HTTP/TLS 和伪造头断言。
- [x] 运行定向代理测试；提交后运行三平台 CI。

## 任务 2：完整快照与输入指纹

文件：packages/cli/src/build/snapshot.ts、artifact.ts、app.ts、plugins.ts；packages/cli/src/config/index.ts、snapshot.ts；packages/cli/src/generation/build.ts；packages/cli/src/build/discovery.ts。

- [x] 先在 test/build/snapshot.test.ts 调用 collectNodeArtifacts(root, entries, { snapshot: true })，执行计算路径 require 和资源读取，确认旧收集逻辑缺少目标而失败。
- [x] 覆盖 .node/.wasm 字节、空目录、排除规则和越界链接；在 test/build/inputs.test.ts 覆盖资源添加、删除、修改。
- [x] 实现受边界检查的完整树扫描、目录元数据和 nodeSnapshot.exclude 校验。
- [x] 改用 node/project/ 统一文件布局；保留 plugins.includes，更新轮询与发现校验。
- [x] 运行 pnpm --filter @nexusmc/polyroute-cli exec vitest run --config ../../vitest.config.ts test/build test/config，并检查输入与代次边界。

## 任务 3：真实 npm 包经 Gateway 验收

文件：packages/cli/test/command/npm.test.ts；fixtures/node-runtime/package.json；pnpm-lock.yaml；通用 discovery/lifecycle fixtures；scripts/packages/install.mjs。

- [x] 固定安装 @node-rs/xxhash、sql.js、prisma/@prisma/client、redis 与 nodemailer 测试版本。
- [x] 先运行新测试并观察旧产物路径无法满足动态导入/资源查找。
- [x] 经公开 Gateway 验证 .node 哈希、Wasm SQL、生成的 Prisma 客户端 SQLite 查询、动态 ESM/CJS 与 fs 读写。
- [x] 使用本地 Redis/SMTP 协议服务验证真实客户端连接，不访问外部账户；测试关闭时释放所有进程和连接。
- [x] 编辑冻结资源，确认 Node 更新复用 Gateway，回滚恢复文件内容；可变数据使用排除目录。

## 任务 4：文档、完整验证与交付

- [x] 更新 README.md 和 docs/dependencies.md：安装、生成步骤、文件路径、排除规则、ABI/系统依赖及回滚边界。
- [x] 运行 pnpm check:structure、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install、git diff --check。
- [x] 检查规格覆盖与代码质量，修复发现；推送草稿 PR 并检查三平台 CI。

## 任务 5：按用户澄清清理依赖边界

- [x] 明确只保留标准 Node/npm 行为，不增加第三方包专用适配层。
- [x] 从 CLI、Node、Go 三个包清单和锁文件移除全部可选 Fastify 插件。
- [x] 删除可选插件专用兼容测试，保留原生路由、流式传输、文件快照、失败候选与连接关闭测试。
- [x] 把普通 npm 样本与 ws 仅放在私有 fixtures/node-runtime 应用中。
- [x] 更新依赖治理检查，防止可选 Fastify 插件重新进入发布包清单。
- [x] 执行完整回归、tarball 与独立安装验收，确认清理不削弱通用运行能力。

## 验证记录

- 行为改动前观察到 12 个快照/配置失败，随后补充的目录、原生扩展和复制完整性测试也先验证失败，再实施修复。
- 本地完整回归：81 个测试文件、777 个用例通过，1 个 Go 联网验收按环境开关跳过。
- pnpm install --frozen-lockfile、pnpm check:structure（225 个代码文件）、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install、git diff --check 均通过。
- 独立安装验收首次与全量构建并行时超过原有 20 秒启动预算，串行复测通过；没有为掩盖失败而放宽启动断言。
- 移除可选 JWT 插件后的 Gateway 压测脚本 --smoke 通过；新负载仅检查固定 Bearer token，不与旧 JWT 插件负载的绝对吞吐数字直接比较。
- CI 回环地址修复已通过 Linux/macOS/Windows；完整变更的持续集成状态由草稿 PR #12 的 Actions checks 记录。
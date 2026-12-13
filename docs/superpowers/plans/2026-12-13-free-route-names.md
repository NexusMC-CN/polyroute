# 自由命名文件路由实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 逐任务实现并审查此计划；测试先于实现。

**目标：** TS/ReScript 文件路由允许自由命名，通过方法导出发现路由，保留编译器和路由冲突约束。

**架构：** Autoload 解析候选源码并跳过辅助文件；ReScript adapter 只依赖完整模块身份和真实编译输出；CLI 沿用现有构建发布流程。

**技术栈：** TypeScript、ReScript 12.3.1、Babel parser、Vitest、Fastify、Go Gateway。

## 全局约束

- 文件名不参与 URL；目录、prefix 和 routeParams 沿用当前行为。
- 普通 helper 不成为路由；扫描不执行源码；`.d.ts` 不成为路由。
- 保留旧入口诊断、Go `route.go`、Core 冲突校验、不可变代次和 Node-only 更新不重启 Gateway。
- ReScript 在原目录由项目 compiler 编译，不改写配置；移除 `route_` 和去前缀名称保留规则，保留实际模块身份唯一性。
- 详细行为见 `docs/superpowers/specs/2026-12-13-free-route-names-design.md`。只在本 worktree 修改，勿触碰原检出的改动。

## Task 1: 按方法导出发现自由命名路由

**文件：** `packages/autoload/src/route/scan.ts`、`src/adapters/typescript.ts`、`src/adapters/rescript.ts`、必要的内部小 helper、`packages/autoload/test/route/scan.test.ts`。

- [x] 先添加普通文件名测试：`users/Users.res` 导出 get，`users/Create.ts` 导出 POST；预期同为 `/users`、方法各异；确认当前扫描遗漏而失败。
- [x] 添加 helper 跳过测试：普通 TS value/type/default export、普通 ReScript helper、嵌套与字符串里的方法、声明文件；不得执行模块。
- [x] 添加普通命名与旧入口兼容、同方法冲突、重复完整 ReScript module、合法 `route.res` 与 `route_lower.res` 用例；移除旧前缀保留语义的断言。
- [x] 实现按语言扩展名选择、方法解析和空候选跳过；普通模块的辅助导出不报错；保留旧显式路由的严格错误，HTTP 方法重复和误写诊断。顶层公开方法才算 ReScript 路由，`@private` 方法不能发布。
- [x] URL 解析只对真实路由进行；模块冲突比较实际完整 stem，不再比较去前缀名称；保持确定排序。
- [x] 运行 `pnpm --filter @nexusmc/polyroute-autoload test`、`pnpm typecheck` 和 `pnpm check:structure`；记录红绿证据，提交 task 1。

示例行为断言：

```ts
expect(routes.map(({path, methods}) => ({path, methods}))).toEqual([
  {path: '/users', methods: ['GET']},
  {path: '/users', methods: ['POST']},
])
```

## Task 2: 放开 ReScript 构建入口命名

**文件：** `packages/rescript/src/build/index.ts`、`packages/rescript/test/build/index.test.ts`。保留历史 PoC 负例及历史 acceptance helper。

- [x] 先添加真实 compiler 用例，将 fixture 两个源文件分别重命名为 `Users.res`、`Posts.res`；自定义 suffix 保持 `.route.mjs`；断言实际 entries 和 Node 返回原始两条共享/相对资源结果；观察前缀校验导致失败。
- [x] 移除 route_ 正则及去前缀名称的保留规则；使用完整文件 stem 处理重复模块，仍验证 `.res`、项目路径、实际编译输入和 emitted entry。依赖 compiler 判断源码名称是否合法。
- [x] 把旧 `route_UsersRoute.res` 与 `UsersRoute.res` 的拒绝测试改成实际成功加载测试；仍拒绝实际冲突的 `Route_UsersRoute.res`，报告两源路径。
- [x] 真实编译覆盖单个 route.res、普通大小写名字、共享模块/资源、自定义 suffix、源码诊断、增量修改、未编译源码及陈旧产物拒绝。
- [x] 运行 `pnpm --filter @nexusmc/polyroute-rescript test`、`pnpm typecheck` 和 `pnpm check:structure`；记录红绿证据，提交 task 2。

核心输出断言：

```ts
expect(result.entries.get('src/routes/users/Users.res')).toBe('src/routes/users/Users.route.mjs')
expect(outputs).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
```

## Task 3: CLI 验收、示例和用户文档

**文件：** `packages/cli/test/command/integration.test.ts`、`README.md`、`docs/progress.md`；必要时 `packages/cli/src/command/init.ts` 与对应 init 测试。

- [x] 先在真实 CLI fixture 副本中把 TS/ReScript routes 改为普通文件名；构建并启动后断言 `/profiles/me` 与 `/catalog` 原响应、routes --json 中普通来源；确认测试在任务 1/2 前旧实现下会失败（临时替换 dist 时应避免并行）。
- [x] 加一个无方法 helper，证明没有多余公网路由；既有 dev Node-only 流程用普通命名入口验证更新不重启 Gateway，构建失败仍服务旧代次。
- [x] README 更新命名约定、示例、helper 识别、同目录不同方法与 ReScript 模块唯一性；保留历史规格的日期与结果，只通过新规格说明更新。
- [x] 运行聚焦 CLI integration；完成分支审查后运行 `pnpm check:structure`、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install`。记录实际命令、结果和平台边界；提交 task 3。

## 交付

独立分支 `codex/free-route-names-20261213`，任务间规格/质量审查，最终整分支审查。不自动合并或发布；保留可审阅的 worktree 和提交。


## 执行记录

2026-12-13：用户在同一工作流追加确认 Go `[...path]` catch-all。两个计划按顺序在同一隔离分支完成。新增 .resi 可见性缺口经真实编译器观察和失败测试验证后补齐。代理分派不可用，本轮采用内联实现与规格/diff 自查。完整验证命令、逐包结果、仓库外安装和一次未复现的启动探测观察见 docs/progress.md 的 2026-12-13 条目；没有放宽生产校验或测试断言。

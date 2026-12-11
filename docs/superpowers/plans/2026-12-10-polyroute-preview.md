# PolyRoute 三语言预览版实现计划

> 路由和 Fastify 插件的当前实现增量见 2026-12-11-fastify-routing-plugins.md，它覆盖本计划中早期 Gateway 全量选路与插件实现假设。

> **面向 AI 代理的工作者：** 使用 `superpowers:subagent-driven-development` 逐任务执行并审查本计划；每个生产行为先按 `superpowers:test-driven-development` 写失败测试，完成前按 `superpowers:verification-before-completion` 验证。实现从独立 Git worktree 开始。步骤使用复选框跟踪。

**目标：** 在同一应用中提供 TypeScript、ReScript 和 Go 路由，通过单一 Go Gateway 提供 HTTP 服务，并以可回退的构建代次管理各 Runtime。

**架构：** Go Handler 和 Go Gateway 编译进同一个 Go 进程；TypeScript 与 ReScript 共用私有 Fastify Node Runtime。CLI 依据构建期 Descriptor 生成运行期 Manifest；Node-only generation 更新复用 Go Gateway，Go 变更则编译新 Gateway 并允许短暂停服重启。

**技术栈：** pnpm workspace；Node.js 24+；Fastify 5；TypeScript compiler API 与项目 `tsc` emit；项目本地 ReScript compiler；Go 1.26+；Vitest、Go `testing`、跨平台 CLI integration fixtures。

**设计依据：** `docs/superpowers/specs/2026-12-10-polyroute-preview-design.md`。发布包名按规格中的十个 `@nexusmc/*` 名称固定。

---

## 文件结构

- 创建：`package.json`，根级 workspace scripts 与工具依赖。
- 创建：`pnpm-lock.yaml`，锁定所有 workspace tools。
- 创建：`pnpm-workspace.yaml`，登记十个 npm workspace package。
- 创建：`tsconfig.json`、`vitest.config.ts`、`.gitignore`，统一 TypeScript、测试、workspace source aliases 和生成目录规则。
- 创建：`scripts/packages/verify.mjs`，逐 package 执行 npm pack dry-run 并检查 tarball 文件清单。
- 创建：`packages/core/`，路由路径、Route ID、Descriptor、Manifest、冲突规则。
- 创建：`packages/shared/`，Gateway↔Node 内部协议 schema 与 health payload。
- 创建：`packages/autoload/`，目录扫描与语言源码适配入口。
- 创建：`packages/typescript/`，TypeScript Handler 类型与导出发现。
- 创建：`packages/rescript/`，ReScript Handler 绑定、编译 adapter 和唯一模块映射。
- 创建：`packages/plugin/`，Node 插件 API 与依赖拓扑排序。
- 创建：`packages/node/`，Fastify Runtime、私有 HTTP server、Handler loader 和 health endpoints。
- 创建：`packages/go/`，Go source mapper、Gateway templates、Go build runner。
- 创建：`packages/cli/`，build/dev/start、generation orchestration 与进程生命周期。
- 创建：`packages/polyroute/`，公开入口包与用户配置 API。
- 创建：`fixtures/polyglot-app/`，实际 TypeScript、ReScript 和 Go 混合应用。
- 创建：各 package 的 `test/` 与适配器 fixtures；Go 测试 fixture 独立放入 `packages/go/testdata/`。
- 修改：`README.md`，首版安装前置条件、文件约定、命令及明确限制。

## 执行前置条件

当前目录不是 Git repository。开始实施前，先把已审阅的规格、PoC 矩阵、计划和 `AGENTS.md` 放入初始化后的默认分支基线提交；随后按 `using-git-worktrees` 在 `E:\CodexTrees\polyroute-preview\polyroute` 创建实现 worktree，并从任务 1 开始。不得在未隔离的默认分支中执行生产代码任务。

## 全局约束

- 公开路由语法只支持静态路径段和单段 `[name]` 动态路由；catch-all 暂不支持。
- `.polyroute` 只放 Manifest、cache 和 build generation；Go Import Path 禁止包含点号开头路径段。
- Go 生成 Package 放进 Go module 内合法目录 `polyroute_generated/`；scanner 排除它。
- Go 源码必须以完整 Package 映射，并保留 helper、Build Tags、文件平台后缀和 `go:embed` 资源；不改写用户 `go.mod` / `go.work`。
- 描述构建输入的 `RouteBuildDescriptor` 与 Runtime 消费的 `RouteManifest` 是不同类型。
- Runtime Manifest 记录 `gatewayArtifactId`、`goRegistryId`，Go Handler 以编译进 Gateway 的 `handlerKey` 查找；registry ID 不等同于完整 Gateway binary ID。
- Node-only 更新不得执行 Go 编译；Gateway 能在进程内校验并原子重载兼容 Manifest。
- CLI 与 Gateway 通过 loopback control listener 和随机令牌进行 generation reload；Node proxy 与 Gateway control 使用不同监听地址和令牌。
- 请求只交给 Manifest 选出的 Runtime；运行时故障不触发其它语言 fallback。
- 每个生产行为先提交失败测试，再实现最少行为；配置和 PoC 文件不声称通过 TDD 红绿循环。

### 任务 1：建立 npm workspace

**文件：**
- 创建：`package.json`
- 创建：`pnpm-workspace.yaml`
- 创建：`tsconfig.json`
- 创建：`vitest.config.ts`
- 创建：`.gitignore`
- 创建：十个 `packages/*/package.json`
- 创建：十个 `packages/*/tsconfig.json`
- 创建：`packages/*/src/index.ts`

- [ ] **步骤 1：建立根 workspace 配置**

根 `package.json` 声明 `private: true`、`type: "module"`、`packageManager`、`engines.node: >=24`，并在根 devDependencies 固定 `vitest`、`typescript`、`rescript` 与 `@types/node`；ReScript PoC 使用 lockfile 中同一版本的 compiler。`pnpm-workspace.yaml` 只包含 `packages/*`。

- [ ] **步骤 2：创建十个 workspace package manifest**

逐字使用设计规格中的十个包名。所有 package 初始版本为 `0.1.0-preview.0`，声明 `type: "module"`、`exports` 指向 `./dist/index.js` / `./dist/index.d.ts`，`files` 只包含构建输出及明确需要发布的 bindings/templates。每个 package 声明 `build: tsc -b`、`test: vitest run --config ../../vitest.config.ts`、`typecheck: tsc -b --pretty false`。只有 `polyroute-cli` 声明 `polyroute` bin 且指向 `./dist/cli.js`。

- [ ] **步骤 3：运行 workspace 自检**

运行：`pnpm -r list --depth -1`

预期：只列出十个 `@nexusmc/*` package，名称与规格逐字一致；命令退出码为 0。

- [ ] **步骤 4：安装并锁定 workspace 工具链**

运行：`pnpm install`

预期：生成 `pnpm-lock.yaml`；ReScript compiler、Vitest 与 TypeScript 可由 workspace 和 `fixtures/rescript-mapping` 调用。Vitest aliases 把十个 `@nexusmc/*` 包名映射到 workspace `src/index.ts`，使行为测试可在 package build 前运行。

- [ ] **步骤 5：提交 workspace 基线**

```bash
git add package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json vitest.config.ts .gitignore packages
git commit -m "chore: scaffold polyroute workspaces"
```

### 任务 2：实现路径规范化与稳定 Route ID

**文件：**
- 创建：`packages/core/src/route/path.ts`
- 修改：`packages/core/src/index.ts`
- 创建：`packages/core/src/route/id.ts`
- 创建：`packages/core/test/route/path.test.ts`
- 创建：`packages/core/test/route/id.test.ts`

- [ ] **步骤 1：先写路径映射失败测试**

```ts
import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc/polyroute-core'

describe('parseRouteDirectory', () => {
  it('maps one dynamic directory to one URL parameter', () => {
    expect(core.parseRouteDirectory('users/[id]')).toEqual({
      path: '/users/:id',
      segments: [
        { kind: 'static', value: 'users' },
        { kind: 'param', name: 'id' },
      ],
    })
  })
})
```

- [ ] **步骤 2：运行 Core 测试确认功能缺失**

运行：`pnpm --filter @nexusmc/polyroute-core test`

预期：测试从现有 package entry 正常解析，因 `core.parseRouteDirectory` 尚未定义而失败；失败来自断言，不来自 package/module resolution。

- [ ] **步骤 3：实现受限路径解析器**

实现 `parseRouteDirectory(relativeDirectory: string): ParsedRouteDirectory`。拒绝空参数名、重复动态参数名、catch-all、`.`/`..` 段、绝对路径、反斜杠和编码分隔符；静态段保留原字符并按规格进行大小写敏感匹配。

在 `packages/core/src/index.ts` 导出实现，使 package import 与下游调用使用同一公共 entry。

- [ ] **步骤 4：为稳定 ID 写测试并运行红灯**

用 `import * as core from '@nexusmc/polyroute-core'` 写测试，断言同一 namespace、language、规范相对文件路径生成相同 ID；扫描顺序与 Handler 源码内容变化不影响 ID；路径移动会改变默认 ID；显式 ID 被原样保留；短哈希冲突必须报错。

运行：`pnpm --filter @nexusmc/polyroute-core test -- route-id.test.ts`

预期：测试因 Route ID API 缺失失败。

- [ ] **步骤 5：实现 SHA-256 Route ID 并运行绿灯**

实现 `deriveRouteId({ namespace, language, sourceFile, explicitId? })`。项目相对路径使用 `/` 分隔，SHA-256 截取至少 16 个十六进制字符，并在 Route ID 集合中做冲突检查。

运行：`pnpm --filter @nexusmc/polyroute-core test`

预期：路径与 ID 测试全部通过；非法输入给出可定位的错误。

- [ ] **步骤 6：提交 Core 路径与 ID**

```bash
git add packages/core/src/route/path.ts packages/core/src/route/id.ts packages/core/test/route/path.test.ts packages/core/test/route/id.test.ts
git commit -m "feat(core): normalize route paths and ids"
```

### 任务 3：实现路由冲突检查

**文件：**
- 创建：`packages/core/src/route/conflict.ts`
- 创建：`packages/core/test/route/conflict.test.ts`

- [ ] **步骤 1：写冲突矩阵测试**

用 `import * as core from '@nexusmc/polyroute-core'` 写测试，断言以下行为：同 Method 的相同静态路径冲突；不同 Method 可共存；参数名不同的同形动态路径冲突；静态 `/profiles/me` 与动态 `/users/[id]` 共存且静态优先；catch-all 被拒绝；重复 Method 不被忽略。

- [ ] **步骤 2：运行测试确认失败**

运行：`pnpm --filter @nexusmc/polyroute-core test -- route-conflict.test.ts`

预期：因 `validateRouteSet` 缺失而失败。

- [ ] **步骤 3：实现规范化冲突算法**

实现 `validateRouteSet(routes): RouteConflict[]`。冲突 key 使用 HTTP Method 和规范化 segment signature；错误包含两个 Source Path、Method 和 canonical path。

- [ ] **步骤 4：运行完整 Core 测试**

运行：`pnpm --filter @nexusmc/polyroute-core test`

预期：路径、ID、冲突测试全部通过。

- [ ] **步骤 5：提交冲突校验**

```bash
git add packages/core/src/route/conflict.ts packages/core/test/route/conflict.test.ts
git commit -m "feat(core): reject ambiguous route registrations"
```

### 任务 4：验证 ReScript 源码投影

**文件：**
- 创建：`fixtures/rescript-mapping/package.json`
- 创建：`fixtures/rescript-mapping/rescript.json`
- 创建：`fixtures/rescript-mapping/src/Shared.res`
- 创建：`fixtures/rescript-mapping/src/routes/users/route.res`
- 创建：`fixtures/rescript-mapping/src/routes/posts/route.res`
- 创建：`fixtures/rescript-mapping/src/js/local/helper.js`
- 创建：`fixtures/rescript-mapping/src/assets/schema.json`
- 创建：`packages/rescript/test/poc/mapping.test.ts`
- 创建：`docs/superpowers/specs/2026-12-10-polyroute-rescript-poc-results.md`

- [ ] **步骤 1：创建最小 ReScript fixture**

两个 `route.res` 都引用 `Shared.res`；`src/routes/users/route.res` 用 `@module("../../js/local/helper.js")` 绑定本机 JS 模块，另一个通过本机 JS helper 读取 JSON 资源。`rescript.json` 保持 fixture 自身项目配置。

- [ ] **步骤 2：运行官方 compiler 建立基线**

运行：`pnpm --dir fixtures/rescript-mapping exec rescript build`

记录真实结果：重复 basename 是否冲突、实际 JS 后缀和输出路径、JS 相对 import 基准目录、`.cmi`/缓存变化和错误中的源文件位置。

- [ ] **步骤 3：验证候选唯一模块映射**

由独立 PoC 测试生成 `Route_Users_<id>` 与 `Route_Posts_<id>`，再运行 compiler 和 Node loader。修改单一路由一次，检查另一条产物是否保持且缓存有复用证据。

运行：`pnpm --filter @nexusmc/polyroute-rescript test -- mapping-poc.test.ts`

预期：若项目导入、相对 JS/资源、缓存或诊断任一失败，测试结果记录为不支持源码投影，不把失败通过路径重写隐藏。

- [ ] **步骤 4：落实一个可验证的首版结果**

若 PoC 通过，记录生成入口和产物发现算法；若不通过，将 ReScript route 文件契约设为 `route_<UniqueModuleName>.res`，其中 `<UniqueModuleName>` 在整个 ReScript project 内唯一且以大写字母开头；写入重复 module name 与非法文件名的构建错误测试。两种结果都必须让测试给出单一、可复现结论。

- [ ] **步骤 5：运行 ReScript PoC 与结果检查**

运行：`pnpm --filter @nexusmc/polyroute-rescript test -- mapping-poc.test.ts`

预期：所有选定支持的场景通过；限制场景有明确错误；结果文档列出命令、compiler version、产物后缀与被允许的边界。

- [ ] **步骤 6：提交 ReScript 验证结果**

```bash
git add fixtures/rescript-mapping packages/rescript/test/poc/mapping.test.ts docs/superpowers/specs/2026-12-10-polyroute-rescript-poc-results.md
git commit -m "test(rescript): verify route source mapping"
```

### 任务 5：验证 Go 源码投影与 module 上下文

**文件：**
- 创建：`packages/go/testdata/mapping-app/go.mod`
- 创建：`packages/go/testdata/mapping-app/go.work`
- 创建：`packages/go/testdata/mapping-app/internal/guard/guard.go`
- 创建：`packages/go/testdata/mapping-app/src/internal/audit/audit.go`
- 创建：`packages/go/testdata/mapping-app/src/routes/users/[id]/route.go`
- 创建：`packages/go/testdata/mapping-app/src/routes/users/[id]/helper.go`
- 创建：`packages/go/testdata/mapping-app/src/routes/users/[id]/assets/schema.json`
- 创建：`packages/go/testdata/mapping-app/src/routes/users/[id]/schema_embed.go`
- 创建：`packages/go/testdata/mapping-app/probe/main.go`
- 创建：`packages/go/test/poc/package/map.ts`
- 创建：`packages/go/test/poc/mapping.test.ts`
- 创建：`docs/superpowers/specs/2026-12-10-polyroute-go-poc-results.md`

- [ ] **步骤 1：写 Go mapping integration test**

测试从含 `[id]` 的源码目录映射完整 Package 到 `src/polyroute_generated/routes/route_<goPackageKey>`；goPackageKey 是 Route ID 的合法派生值，module path 来自 fixture `go.mod`，Handler、同目录 helper、root `internal/guard`、nested `src/internal/audit` imports 和 embed schema 可被 `probe/main.go` 引用。PoC 的 probe 是最小独立 HTTP 入口，不是 PolyRoute Gateway。

- [ ] **步骤 2：确认源目录没有被误当作 Import Path**

从 fixture module root 执行：`go list -m -f '{{.Path}}'`

预期：只返回 fixture 声明的真实 module path；生成器不能产生 `.polyroute/...`、硬编码 `polyroute/...` 或含 `[id]` 的 import path。

- [ ] **步骤 3：运行集成测试验证失败**

运行：`pnpm --filter @nexusmc/polyroute-go test -- go-mapping-poc.test.ts`

预期：因 mapper 或 registry 尚不存在而失败；Go compiler 诊断要归因于 fixture，而不是 package resolution 测试配置错误。

- [ ] **步骤 4：实现 package mirror 与路径推导**

在 `packages/go/test/poc/package/map.ts` 实现 PoC-only `projectRoutePackage({ moduleRoot, modulePath, sourceDir, routeId })`。生成 `route_<sha256(routeId)[0:16]>` 形式的合法 `goPackageKey` 并检测碰撞；递归复制 routeDir 同目录生产 `.go` 文件和嵌套 embed 资源，保留原文件名并排除 `_test.go`；按所有本地 `internal` imports 计算允许根：相同或彼此为祖先时选择最深根，无 internal 依赖时使用 Module 根，互不包含时拒绝。输出至该目录下 `polyroute_generated/routes/<goPackageKey>` 并计算 Import Path。routeDir 下存在 `.go` 子目录时视作独立 Package；若需重写非法 import path，PoC 明确拒绝。PoC helper 不作为生产 API 发布。

- [ ] **步骤 5：构建最小 Go probe 并测试失败边界**

运行：`pnpm --filter @nexusmc/polyroute-go test -- go-mapping-poc.test.ts`

预期：测试生成的 probe 通过 `go build -o <临时目录>/probe[.exe] ./probe` 编译并实际返回 embed 内容与两个 internal 包的结果；生成路径位于 `src/polyroute_generated`，同时满足 module root 和 `src/` internal 规则。非法 mapping 输入在写文件前拒绝；不相交的 `internal` 允许根被拒绝；`go.mod`/`go.work` 原始内容保持不变。生产 Gateway 由任务 9 实现。

- [ ] **步骤 6：提交 Go mapping PoC**

```bash
git add packages/go/testdata/mapping-app packages/go/test/poc/package/map.ts packages/go/test/poc/mapping.test.ts docs/superpowers/specs/2026-12-10-polyroute-go-poc-results.md
git commit -m "test(go): verify in-module route package mapping"
```

### 任务 6：实现 Descriptor、Manifest 与 Artifact ID

**文件：**
- 创建：`packages/core/src/route/descriptor.ts`
- 创建：`packages/core/src/route/manifest.ts`
- 创建：`packages/core/src/artifact/id.ts`
- 创建：`packages/core/test/route/manifest.test.ts`
- 创建：`packages/shared/src/protocol/index.ts`
- 创建：`packages/shared/src/control/index.ts`
- 创建：`packages/shared/test/protocol/index.test.ts`
- 创建：`packages/shared/test/control/index.test.ts`

- [ ] **步骤 1：先写 Manifest 合同测试**

```ts
import * as core from '@nexusmc/polyroute-core'

expect(core.parseManifest({
  manifestVersion: 1,
  generationId: 'gen-a',
  gatewayArtifactId: 'gateway-a',
  nodeArtifactId: 'node-a',
  goRegistryId: 'go-a',
  routes: [],
})).toMatchObject({ manifestVersion: 1, generationId: 'gen-a', gatewayArtifactId: 'gateway-a' })
expect(() => core.parseManifest({ manifestVersion: 99 })).toThrow(/manifestVersion/)
```

- [ ] **步骤 2：运行测试确认失败**

运行：`pnpm --filter @nexusmc/polyroute-core test -- manifest.test.ts`

预期：因 `parseManifest` 和判别联合缺失失败。

- [ ] **步骤 3：实现构建期与运行期判别联合**

实现 TypeScript/ReScript entry/export Descriptor 与 Go package/importPath/handlerKey Descriptor；运行期 Go route 只含 `handlerKey`；运行期 Node route 只含实际 JS `entry` 和 export。Manifest 同时包含 `gatewayArtifactId`、`nodeArtifactId`、`goRegistryId`；Go Registry ID 只标识编译进 Gateway 的 Go route registry，Gateway Artifact ID 标识完整 Go executable。`shared/control.ts` 定义 Gateway loopback reload 请求/响应、control token 与 readiness schema。JSON Schema 校验禁止必需字段缺失和未知大版本。

- [ ] **步骤 4：实现 artifact 与 generation identity**

Artifact ID 输入包含编译后产物摘要、相关配置摘要、对应 lockfile 摘要和工具链版本；`generationId` 包含规范路由表、`gatewayArtifactId`、`nodeArtifactId` 与 `goRegistryId`。仅改 Node 代码只改变 `nodeArtifactId` 和 `generationId`；Go Handler 变化改变 `goRegistryId` 与 `gatewayArtifactId`；只改 Gateway 实现/工具链改变 `gatewayArtifactId`。同输入重跑生成相同 ID。

- [ ] **步骤 5：验证协议和向后拒绝行为**

运行：`pnpm --filter @nexusmc/polyroute-core test -- manifest.test.ts`

预期：valid Manifest 能往返 JSON；缺字段、未知版本、错误 Runtime/语言组合、Go artifact path、无效 handler key、Gateway Artifact ID 不匹配都失败。

- [ ] **步骤 6：提交公共契约**

```bash
git add packages/core/src/route/descriptor.ts packages/core/src/route/manifest.ts packages/core/src/artifact/id.ts packages/core/test/route/manifest.test.ts packages/shared/src/protocol/index.ts packages/shared/test/protocol/index.test.ts
git commit -m "feat(core): define versioned runtime manifest"
```

### 任务 7：实现 autoload 与跨语言冲突扫描

**文件：**
- 创建：`packages/autoload/src/route/scan.ts`
- 创建：`packages/autoload/src/adapters/typescript.ts`
- 创建：`packages/autoload/src/adapters/rescript.ts`
- 创建：`packages/autoload/src/adapters/go.ts`
- 创建：`packages/autoload/test/route/scan.test.ts`

- [ ] **步骤 1：写三语言 scanner fixture 测试**

fixture 包含 `/profiles/me` TypeScript 静态路由、`/users/[id]` Go 动态路由、`/posts` ReScript 路由，以及同形参数冲突和 `polyroute_generated` 目录。

- [ ] **步骤 2：运行测试确认发现行为缺失**

运行：`pnpm --filter @nexusmc/polyroute-autoload test -- scan-routes.test.ts`

预期：因 `scanRoutes` 未实现失败。

- [ ] **步骤 3：实现基于语言 Adapter 的发现**

scanner 只遍历已配置 routes root，排除 `.polyroute`、`node_modules`、`polyroute_generated`、构建输出和符号链接逃逸；各语言 Adapter 提供有效 exports/methods 和 build metadata。

- [ ] **步骤 4：验证冲突和错误定位**

运行：`pnpm --filter @nexusmc/polyroute-autoload test -- scan-routes.test.ts`

预期：静态路由优先，参数名等价冲突报两个源码路径，生成目录不被重复发现，未知导出名失败。

- [ ] **步骤 5：提交 scanner**

```bash
git add packages/autoload/src packages/autoload/test/route/scan.test.ts
git commit -m "feat(autoload): discover and validate routes"
```

### 任务 8：实现 Node/Fastify Runtime 与 TypeScript adapter

**文件：**
- 创建：`packages/typescript/src/handler/index.ts`
- 创建：`packages/node/src/runtime/create.ts`
- 创建：`packages/node/src/route/load.ts`
- 创建：`packages/node/src/health/index.ts`
- 创建：`packages/node/test/runtime/create.test.ts`
- 创建：`packages/node/test/route/semantics.test.ts`

- [ ] **步骤 1：先写 Fastify.inject 行为测试**

断言 Manifest 中的 GET/HEAD/OPTIONS Handler 按 route ID 注册；GET 路由支持 HEAD fallback 且无 Body；显式 HEAD 优先；OPTIONS 只走显式 Handler；未知/未声明 Method 不由 Node Runtime 生成公开 405，而由 Gateway 依据 Manifest 返回 405/Allow；Manifest export 不存在时 Runtime 不 ready。Node request 的 expected Route ID/params 必须与 Fastify 实际匹配结果一致，否则 Runtime 返回 internal mismatch 且不执行 Handler。将 Fastify 自动 HEAD 暴露关闭，避免与 Manifest 重复注册。

- [ ] **步骤 2：运行测试确认 Runtime 未实现**

运行：`pnpm --filter @nexusmc/polyroute-node test -- runtime.test.ts route-semantics.test.ts`

预期：因 `createRuntime` 缺失失败。

- [ ] **步骤 3：实现 Manifest loader 与私有 Runtime**

`createRuntime({ manifestPath, expectedNodeArtifactId, token })` 只加载 schema-valid 的 Node routes，以 `fastify.inject` 覆盖完整测试。真实监听仅绑定 `127.0.0.1`，启动随机 token 校验，启动完成后 readiness 返回 generation 和 artifact id。

- [ ] **步骤 4：实现 TypeScript Handler 类型**

导出 `PolyRouteRequest extends FastifyRequest` 与标准 Handler 类型；用户 handler 保持 Fastify `request` / `reply` 能力，不包装成另一套 HTTP object。

- [ ] **步骤 5：运行 Node Runtime 测试**

运行：`pnpm --filter @nexusmc/polyroute-node test`

预期：Route ID、method 和 Manifest entry 映射正确；非法 token、错误 Artifact ID 与缺少 export 不会 ready。

- [ ] **步骤 6：提交 Node Runtime**

```bash
git add packages/typescript/src packages/node/src packages/node/test
git commit -m "feat(node): serve manifest routes with fastify"
```

### 任务 9：实现 Go Gateway 模板与 Handler Registry

**文件：**
- 创建：`packages/go/src/package/map.ts`
- 创建：`packages/go/src/gateway/generate.ts`
- 创建：`packages/go/templates/gateway/main.go`
- 创建：`packages/go/templates/gateway/registry.go`
- 创建：`packages/go/templates/gateway/control.go`
- 创建：`packages/go/test/package/map.test.ts`
- 创建：`packages/go/test/gateway/runtime.integration.test.ts`
- 创建：`packages/go/test/route/parity.integration.test.ts`
- 创建：`packages/go/test/control-plane.integration.test.ts`
- 修改：Go mapping PoC 通过的 fixture 文件

- [ ] **步骤 1：写 Go Gateway integration test**

先写 package mapper 和 Gateway integration tests：mapper 覆盖完整同 Package 文件投影、embed、build tags、合法 `goPackageKey`、路径穿越、ID hash collision、`internal` 不相容根和 cgo 拒绝；Gateway 测试覆盖 Go handler 响应同进程返回、`GET /users/42` 的 `Request.PathValue("id")` 为 `42`、handlerKey Registry 不匹配时拒绝 Manifest。

- [ ] **步骤 2：运行测试确认 Gateway 缺失**

运行：`pnpm --filter @nexusmc/polyroute-go test -- map-go-package.test.ts go-gateway.integration.test.ts`

预期：因 Gateway generator 未实现失败。

- [ ] **步骤 3：实现生成注册代码和入口**

生产 `mapGoRoutePackage` 复用 PoC 已通过的输入限制和 goPackageKey 算法，但独立暴露 production API 并用 package tests 验证。生成代码只导入合法 `polyroute_generated` 包；Go Gateway 模板生成 `map[string]http.HandlerFunc` Registry，并将 Go Handler 注册进同一 `http.Server`。Gateway 使用统一 route tree 作公开请求的权威选择器；Node 请求附带 expected Route ID/params，Fastify 再匹配同一 Manifest 并验证结果。

- [ ] **步骤 4：验证同进程与模块上下文**

运行：`pnpm --filter @nexusmc/polyroute-go test -- go-gateway.integration.test.ts`

预期：测试 fixture 在不修改应用 `go.mod` / `go.work` 的情况下通过 `go build`，启动后 handler 正常响应；检查进程表仅有一个 Gateway Go 进程。

- [ ] **步骤 5：验证内部请求代理**

实现独立 loopback control listener `POST /__polyroute/control/reload`，由 CLI 传入 control token 和 schema-valid candidate metadata。使用真实 Node Runtime fixture，向内部 Fastify 路由转发一次；外部伪造 Node/control token 与 Route ID Header 的请求被移除或拒绝；Node 不可达时得到 503/502，不执行 Go fallback。

- [ ] **步骤 6：验证路由 parity 与 control plane**

对 `GET /profiles/me` 运行 Gateway 与生产 Fastify 双边验证；对 `/users/42` 运行 Gateway Go matcher，并在 shadow Fastify instance 装入同一 Route Descriptor 验证 Route ID/params。对 HEAD fallback、显式 HEAD、显式 OPTIONS、405/Allow、未知路径 404、尾斜线和编码路径运行同一表格用例。模拟 control token 错误、Manifest 越出 build root、goRegistryId 或 gatewayArtifactId 不匹配、Node readiness 不匹配；所有拒绝都保持旧 route table 与 Node process。

- [ ] **步骤 7：提交 Gateway、Registry 与 control plane**

```bash
git add packages/go/src packages/go/templates packages/go/test packages/go/testdata
git commit -m "feat(go): generate gateway with in-process handlers"
```

### 任务 10：实现 generation staging 与 last-good 回退

**文件：**
- 创建：`packages/cli/src/generation/build.ts`
- 创建：`packages/cli/src/generation/pointer.ts`
- 创建：`packages/cli/src/generation/node.ts`
- 创建：`packages/cli/src/generation/gateway.ts`
- 创建：`packages/cli/src/generation/rollback.ts`
- 创建：`packages/cli/test/generation/rollback.test.ts`
- 创建：`packages/cli/test/build/reuse.test.ts`

- [ ] **步骤 1：写 Node-only 与失败回退测试**

测试构建 TS 路由时仅调用 TypeScript/ReScript 构建器而不调用 Go；Node candidate readiness 成功后 Gateway 接受同 `goRegistryId` 和 `gatewayArtifactId` Manifest；Gateway reload 拒绝、Node readiness 拒绝、reload 后 current pointer 写失败、Gateway 在 pointer 提交前 crash/restart 时，旧 route table/Node 仍服务；Go compiler 失败时 active generation 与正在服务的 Node artifact 不变。

- [ ] **步骤 2：运行测试确认 generation manager 缺失**

运行：`pnpm --filter @nexusmc/polyroute-cli test -- generation-rollback.test.ts artifact-reuse.test.ts`

预期：因 generation manager 未实现失败，测试使用可控 fake compiler 和 fake Gateway control endpoint 断言调用次数、协议输入与状态码；重启用 fake Supervisor 重建 CLI/Gateway 并恢复当前指针，不模拟应用内部结果逻辑。

- [ ] **步骤 3：实现不可变候选代次**

每个候选 build 写入 `.polyroute/builds/<generationId>.tmp`；验证 descriptor、冲突、产物和 Registry ID 后改名为不可变 `<generationId>`。失败清除临时目录，不修改 current pointer。

- [ ] **步骤 4：实现 Node-only reload**

启动候选 Node Runtime、校验 `nodeArtifactId`，再通过 loopback control listener 和独立 token 让当前 Gateway reload 同时匹配 `gatewayArtifactId` / `goRegistryId` 的 Manifest 与 Node endpoint；收到 Gateway 返回的 candidate `generationId` 后写入 current pointer；写入失败则请求 Gateway reload 回旧 generation，旧 Node child 保持运行。current pointer 成功后才 drain 旧 Node child。goRegistryId 不变时拒绝调用 Go 编译器。

- [ ] **步骤 5：实现 Gateway restart/rollback**

编译新的 Go Gateway 后先执行隔离 `--check` 并核对新 `goRegistryId` / `gatewayArtifactId`。原子写 candidate current pointer 后短暂关闭旧 Gateway并启动新 binary；readiness 失败时恢复旧 pointer 和 binary，再启动旧版本。分别测试 pointer write failure、new Gateway startup failure 与 health mismatch；三种情况下旧 Node child 保持运行。

- [ ] **步骤 6：运行 transaction tests**

运行：`pnpm --filter @nexusmc/polyroute-cli test -- generation-rollback.test.ts artifact-reuse.test.ts`

预期：Node-only 路径 Go compiler 调用数为 0；Go restart 路径完成后 Gateway port 不变；所有失败情形 current generation 保持原值。

- [ ] **步骤 7：验证成功更新后的显式 rollback**

分别完成一次 Node-only 更新和一次 Go 更新后执行 `polyroute rollback <previousGenerationId>`。预期：Manifest、`gatewayArtifactId`、`nodeArtifactId`、`goRegistryId` 和 Gateway/Node 进程回到同一旧 generation；端口与路由响应恢复；不存在该 ID 的目标在改 current pointer 前被拒绝。

- [ ] **步骤 8：提交 generation manager**

```bash
git add packages/cli/src/generation/build.ts packages/cli/src/generation/pointer.ts packages/cli/src/generation/node.ts packages/cli/src/generation/gateway.ts packages/cli/src/generation/rollback.ts packages/cli/test
git commit -m "feat(cli): stage and roll back runtime generations"
```

### 任务 11：实现 Plugin API 与公开 Facade

**文件：**
- 创建：`packages/plugin/src/plugin/index.ts`
- 创建：`packages/plugin/src/dependency/resolve.ts`
- 创建：`packages/plugin/test/dependency/resolve.test.ts`
- 创建：`packages/polyroute/src/index.ts`
- 创建：`packages/polyroute/test/api/public.test.ts`

- [ ] **步骤 1：写 Node plugin dependency tests**

测试插件依赖按拓扑序注册、缺失依赖与环在启动前失败、插件不得在 Runtime ready 后新增公开路由。

- [ ] **步骤 2：运行测试确认缺少 Plugin API**

运行：`pnpm --filter @nexusmc/polyroute-plugin test`

预期：因 plugin resolver 尚不存在失败。

- [ ] **步骤 3：实现静态 Node plugin registry**

定义 `PolyRoutePlugin { name, dependencies, register }`；依赖图仅在 Node Runtime startup resolve，路由必须先进入 Manifest。

- [ ] **步骤 4：导出公开入口并验证 package graph**

`@nexusmc/polyroute` 导出 config/types/CLI facade；依赖方向符合设计规格，core 与 shared 没有反向 package import。

- [ ] **步骤 5：运行 Plugin 与 Facade tests**

运行：`pnpm --filter @nexusmc/polyroute-plugin test && pnpm --filter @nexusmc/polyroute test`

预期：插件测试和公开 API import 测试全部通过。

- [ ] **步骤 6：提交 Plugin 和 Facade**

```bash
git add packages/plugin/src packages/plugin/test packages/polyroute/src packages/polyroute/test
git commit -m "feat(plugin): add node plugin registry and facade"
```

### 任务 12：完成 CLI、混合应用与跨平台发布校验

**文件：**
- 创建：`packages/cli/src/command/init.ts`
- 创建：`packages/cli/src/command/build.ts`
- 创建：`packages/cli/src/command/dev.ts`
- 创建：`packages/cli/src/command/start.ts`
- 创建：`packages/cli/src/command/rollback.ts`
- 创建：`packages/cli/src/cli.ts`，作为 `polyroute` bin 的生成入口
- 创建：`packages/cli/test/command/integration.test.ts`
- 创建：`fixtures/polyglot-app/polyroute.config.ts`
- 创建：`fixtures/polyglot-app/src/routes/profiles/me/route.ts`
- 创建：`fixtures/polyglot-app/src/routes/users/[id]/route.go`
- 创建：`fixtures/polyglot-app/src/routes/catalog/route.res`；若 ReScript PoC 不支持重复 basename，文件名固定为 `route_CatalogRoute.res`
- 创建：`fixtures/polyglot-app/src/routes/go-health/route.go`
- 创建：`.github/workflows/ci.yml`
- 修改：`README.md`
- 修改：`scripts/packages/verify.mjs`

- [ ] **步骤 1：写 CLI smoke tests**

从 fixture root 执行 CLI build/dev/start；一次构建产出有效 Manifest、Node artifact、Go registry 和 Gateway artifact；curl 同一公开端口的 `GET /profiles/me`、`GET /users/42`、`GET /catalog`、`GET /go-health`；检查 `/livez` 和 `/readyz`。

- [ ] **步骤 2：运行测试确认 CLI command 缺失**

运行：`pnpm --filter @nexusmc/polyroute-cli test -- commands.test.ts`

预期：因 command handlers 未实现失败。

- [ ] **步骤 3：实现 init/build/start**

`init` 写最小 config 和 routes 示例；`build` 按设计生成候选 generation；`start` 验证 toolchain、启动 Node child 和 Go Gateway，并监听唯一公开端口；`rollback` 只接受已存在的 immutable previous generation 并完整还原该代次的 Node 与 Go artifacts。

- [ ] **步骤 4：实现 dev supervision**

TS/ReScript 变化走 Node-only update；Go source/helper/embed/config 变化走 Gateway rebuild/restart；compiler error 保留 last-good；路由冲突不切 generation。

- [ ] **步骤 5：运行三语言黑盒测试**

运行：`pnpm --filter @nexusmc/polyroute-cli test -- commands.test.ts`

预期：静态 `GET /profiles/me` 走 TS；`GET /users/42` 走 Go 且 `id=42`；Node 请求由 Gateway 与 Fastify 选中同 Route ID/params。另测 HEAD fallback、显式 HEAD、显式 OPTIONS、405/Allow、404、大小写、尾斜线、查询串和非法编码；Node unavailable 返回 503/502 而不会落到 Go；Go restart 后恢复原公开端口。

- [ ] **步骤 6：构建与 pack 所有 npm packages**

运行：`pnpm -r test && pnpm -r typecheck && pnpm -r build && node scripts/packages/verify.mjs`

预期：十包均生成 tarball；`scripts/packages/verify.mjs` 在每个 package 工作目录分别调用 `npm pack --dry-run --json` 并断言 Go package 包含 Gateway templates、ReScript package 包含 bindings、fixture secrets/临时 generation/测试私钥未进入任一 tarball。

- [ ] **步骤 7：运行 Go 与跨平台 CI**

运行：`pnpm --filter @nexusmc/polyroute-go test && pnpm -r test`

CI 使用 Windows、Linux、macOS runners；每个平台安装 Node 24 与 Go 1.26+，缺少 Go / ReScript compiler 时 CLI 输出对应安装提示和失败码。

- [ ] **步骤 8：提交 CLI 和预览版样例**

```bash
git add packages/cli/src packages/cli/test fixtures/polyglot-app .github/workflows/ci.yml README.md
git commit -m "feat(cli): run the polyglot preview app"
```

## 计划自检

- ReScript PoC 与 Go mapping PoC 都在生产 adapter 前完成，并有独立结果文档。
- 用户 Go module/context、Go Handler Registry、Go Gateway 的进程模型相互一致。
- `.polyroute` 不用于 Go package import；测试会检查生成 Import Path。
- `generationId`、`nodeArtifactId`、`goRegistryId` 在 Node-only 和 Go updates 中分别验证。
- Scanner、Gateway 和 Fastify 的静态/动态路由语义有单项测试和黑盒集成验收。
- 十个 npm workspace 包在任务 1 一次建立，计划没有额外引入另一套命名。
- 每个生产任务都有先失败的测试、最小实现、通过验证和单独提交步骤。

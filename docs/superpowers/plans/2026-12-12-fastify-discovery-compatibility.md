# Fastify 路由发现与扩展兼容性实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 或 executing-plans 逐任务实施；每项交付先测试失败，再最小实现和两阶段审查。开始前读取相关全局技能与仓库 AGENTS.md。

**目标：** 原生 Fastify 插件无需逐条手写第三方路由清单，候选进程采集实际路由后完成跨运行时校验，并以真实插件组合证明兼容范围。

**架构：** Core 拥有采集目录的身份、规范化、冲突与一致性规则；Node 只用原生 hooks 收集注册结果。CLI 将输入快照、候选发现、最终不可变 generation 与正式启动对账拆成明确步骤，只有完整验证后的代次才能进入 Gateway 公网入口。

**技术栈：** Fastify 5 原生 register/onRoute/ready/close、现有 Node 子进程、Core Manifest、Vitest、真实社区插件 fixtures。

**状态：** 2026-12-12 已实施并完成本地验收。复用 Go bridge 的私有 Gateway bootstrap，发现期间的插件初始化可以调用匹配的 Go bridge。执行证据见本文末尾与兼容性结果记录。

## 当前起点与保持的规则

- packages/node/src/runtime/create.ts 已收集 onRoute 事件，但最终只与静态 Manifest 对账；不得把已有 hook 的存在误报成自动发现已完成。
- packages/cli/src/build/app.ts 目前在启动候选前确定 nodeArtifactId、generationId 和全部 Manifest routes；现有顺序不能直接容纳发现后的新路由。
- packages/plugin/src/plugin/descriptor.ts 已允许 routes 缺省，缺省目前不意味着准许任意公开路由。
- 继续使用现有十个包、真实 Node 模块加载、原生 Fastify register、scope、hooks 与关闭机制；不增加另一套插件生命周期。
- 仅从 Fastify 已注册路由发现，不引入其他 Web 框架或其适配层。普通 npm 库继续由应用 Node 模块正常加载。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| packages/core/src/route/catalog.ts、test/route/catalog.test.ts | 观测目录、自动 Route ID、规范化、稳定摘要、显式声明约束和一致性比较 |
| packages/node/src/route/catalog.ts、test/route/catalog.test.ts | 注册前安装 onRoute、收集完整 boot 目录、区分应用路由与探针、拒绝未证明的规则 |
| packages/node/src/runtime/create.ts、index.ts | 区分候选发现与正式严格启动，原生注册行为保持一致 |
| packages/shared/src/discovery/index.ts、test/discovery/index.test.ts | 发现进程 IPC 消息严格解析、限额、成功/失败状态 |
| packages/cli/src/build/discovery.ts、test/build/discovery.test.ts | 准备输入快照、启动发现 child、冻结目录、计算最终 identity 和清理 |
| packages/cli/src/runtime/discovery.ts、runtime/node.ts、runtime/supervisor.ts | 运行原生插件、返回目录、停止 child、正式目录重放验证 |
| packages/cli/src/build/app.ts、generation/build.ts | build 流程接入发现结果；保留不可变最终产物与原子发布 |
| packages/plugin/src/plugin/descriptor.ts、packages/core/src/route/manifest.ts | 省略 routes 的新契约；只在确有结构变动时升级 Manifest，不无故变更版本 |
| packages/node/test/plugin/compatibility.test.ts、packages/cli/test/command/discovery.test.ts | 真实插件、Go/Node 所有权、启动漂移、更新与 rollback |
| scripts/packages/install.mjs、README.md、docs/progress.md | 仓库外安装验收和逐插件版本/前提/证据记录 |

新增源文件和测试按功能目录组织，代码文件名不使用连字符。

## 目录契约与身份

    interface ObservedNodeRoute {
      method: HttpMethod
      path: string
    }

    interface FrozenNodeCatalog {
      catalogVersion: 1
      routes: readonly ObservedNodeRoute[]
    }

Core 导出 freezeNodeRouteCatalog(value)、deriveDiscoveredRouteId(namespace, path)、assertNodeCatalogMatches(expected, actual)。先按 method/path 排序并冻结，再生成稳定摘要；生成顺序和等价 method 数组展开不得影响结果。自动 ID 由 namespace 与原始有效 path 决定，同一路径的不同方法可以共用 ID；与用户显式 ID 的碰撞由现有规则拒绝。

来源没有可靠证据时使用诚实的 runtime plugin catalog 诊断来源；不从函数名或 npm 包名猜测哪个顶层插件注册了路由。显式声明可以保留原 pluginName/id；自动项使用固定的目录来源标识，不为了归属检测包装插件或改变 encapsulation。

第一批仍只接受当前 Core 已证明的静态段、单段参数、末尾 wildcard 和普通七种 HTTP methods。query 不属于路由身份。Fastify constraints、可选参数、regex、自定义 method、改变匹配规则的非默认 router 配置在没有对应所有权 fixture 时拒绝发现并保留清晰诊断；不得把它们退化成普通路径放行。生成 HEAD 和 mount root alias 按实际注册目录保留，不把 /x 与 /x/ 合并。

## 任务 1：Core 观测目录与所有权

- [x] **先写失败测试。** 新建 catalog.test.ts，先验证目录生成顺序不影响规范值，再添加隐式 HEAD、重复注册、显式 ID、Go shadow、Node wildcard fallback、无效 pattern/constraint 的测试。

    import { expect, it } from 'vitest'
    import { freezeNodeRouteCatalog } from '../../src/route/catalog.js'
    it('freezes route order independently of plugin registration order', () => {
      const get = { method: 'GET', path: '/docs' }
      const head = { method: 'HEAD', path: '/docs' }
      expect(freezeNodeRouteCatalog({ catalogVersion: 1, routes: [get, head] }))
        .toEqual(freezeNodeRouteCatalog({ catalogVersion: 1, routes: [head, get] }))
    })

- [x] **确认失败。** 运行 pnpm --filter @nexusmc/polyroute-core exec vitest run --config ../../vitest.config.ts test/route/catalog.test.ts；先补齐可导入类型，再确认规范化或冲突行为失败。
- [x] **最小实现。** catalog 入口使用 unknown 并严格检查字段；沿用 validateRouteSet、既有 path parser 与 Route ID 命名空间校验。已知源 routes 和显式插件声明先校验；新增实际目录与 Go 集合再执行完整所有权检查。显式 routes 是受支持的断言/稳定 ID 来源，声明缺失或方法不符仍拒绝。
- [x] **验证并提交。** 重跑 core 全部测试；准确区分同一 Fastify GET 自动生成的 HEAD 与真正重复的同 method/path，不能用 Set 消掉错误。提交 feat: validate frozen Fastify route catalogs。

## 任务 2：原生 Node 候选发现与严格启动

- [x] **先写失败测试。** 使用 node/test/support/fixture.ts 的 generation helper，准备空插件 Manifest 和原生插件注册 /generated；当前严格模式继续拒绝，新增 discovery 模式返回 GET/HEAD 目录。分别测试 async、callback、fastify-plugin、nested register、prefix、root alias 和显式 HEAD。
- [x] **确认失败。** 运行 pnpm --filter @nexusmc/polyroute-node exec vitest run --config ../../vitest.config.ts test/route/catalog.test.ts test/plugin/index.test.ts；观察 discovery 模式缺失或未声明路由拒绝的预期失败。
- [x] **最小实现。** runtime 注册选项增加 routeMode: 'strict' | 'discover'，默认 strict；onRoute 在插件排队前安装，ready 完成后冻结，只收集业务 Node routes。Fastify 的内部 readiness endpoint 不进入目录；不给 hook 加改变封装的 wrapper；使用 Core 生成身份并在 onRoute 时给可确定的 route config 写入 Route ID。

    // RuntimeRegistrationOptions additions; existing callers remain strict.
    type RouteMode = 'strict' | 'discover'
    interface CatalogRegistration {
      routeMode?: RouteMode
      onCatalog?: (catalog: FrozenNodeCatalog) => void
    }

- [x] **IPC 与正式启动。** discovery child 成功时只返回有版本、输入 identity、目录及摘要的结构化消息，stderr 保留原始插件错误，消息大小与启动时间有界。正式 child 必须从最终 Manifest 重建并比较目录；缺失/新增/变更都拒绝 readiness，环境变量导致的路由漂移也算不一致。
- [x] **验证并提交。** 检查 callback options、函数和连接对象仍在 Node 内创建；scope、onReady/onClose 顺序与现有 tests 一致；失败 child 和普通关闭均释放资源。提交 feat: discover routes during native Fastify boot。

## 任务 3：输入快照、最终 Manifest 与事务发布

不能把发现进程直接运行在之后会被 rename 的最终 generation 目录上：插件可能保存绝对资源路径，懒加载也依赖原模块位置。采用明确的两次候选启动，先保证正确性，重复 boot 成本不在本批优化。

- [x] **先写失败测试。** CLI build/discovery.test.ts 中准备会保存资源绝对路径、请求时再读取文件的本地插件；冻结其 includes。断言发现 child 已停止后，最终正式 child 仍从最终 generation 读取旧快照，修改源资源不影响该代次。
- [x] **确认失败。** 运行 pnpm --filter @nexusmc/polyroute-cli exec vitest run --config ../../vitest.config.ts test/build/discovery.test.ts test/command/discovery.test.ts；记录尚无发现步骤、Manifest 缺少生成路由或资源路径失效的失败。
- [x] **实现下面的精确流水线。** 不在 CLI 构建进程内 import 并执行用户插件；只在受控的 Node child 中运行。源码和映射扫描、已知冲突与 includes 校验先于写入。

    scanAndValidateKnownInputs
      -> compileAndSnapshotInputs
      -> bootstrapCompatiblePrivateGateway
      -> runDiscoveryNodeChild
      -> freezeAndValidateObservedCatalog
      -> stopDiscoveryNodeChild
      -> deriveFinalNodeArtifactAndGenerationIds
      -> stageFinalImmutableGeneration
      -> startFinalNodeAndCompareFrozenCatalog
      -> verifyGatewayAndNodeReadiness
      -> activateAndCommit

- [x] **内容身份。** 给初始编译输入计算 inputNodeArtifactId，不能谎称它就是最终 nodeArtifactId；最终 Node artifact digest 包含冻结目录摘要，generationId 使用最终 routes。准备快照是单独的临时输入树，发现进程在树存续期间运行并在清理前停止；发现前后核对快照和原始构建输入摘要，插件改写输入快照或构建输入漂移均拒绝候选。最终产物目录只在冻结结果确定后生成，已有不可变目录绝不补写 Manifest 或目录文件。
- [x] **构建与启动职责。** build 命令也要产出包含最终目录的 Manifest，因此可启动私有验收子进程，但不开放应用公网端口。普通 start 和 rollback 不重新生成目录；它们对照持久化结果重放插件注册。未配置新路由发现能力的嵌入式 app.register(polyroute) 继续遵循已发布 Manifest，不悄悄托管宿主 app 的其他 routes。
- [x] **失败清理。** 发现异常、Core collision、catalog mismatch、Node readiness 失败、绑定端口失败、pointer 故障时，停止本轮 child、清理本轮临时快照并保留 active。private Gateway candidate 的处理遵循 bridge 计划；Node-only 发现复用兼容 Gateway，不能触发 Go build/restart。
- [x] **验证并提交。** 覆盖没有源 Node routes 但有插件 routes、生成路由改变最终 identity、失败不改变 current/previous、旧目录不变、关闭事件和资源绝对路径；重跑 generation staging、rollback、inputs 和 reuse tests。提交 feat: finalize discovered routes before generation publication。

## 任务 4：代表性原生扩展验收

每个 fixture 记录实际安装的确切版本、Node/Fastify peer 条件和外部前提。先查询 npm 的真实版本与 peerDependencies，再把已选择版本以精确值加入相应测试包及 lockfile；不在计划中猜测未来可用版本。已有 autoload/static 版本和结果不因增加新 fixtures 被删除。

| fixture | 公网行为与生命周期断言 |
| --- | --- |
| 现有 @fastify/autoload、@fastify/static | 不再逐条手写生成路由；prefix、_id、wildcard、GET/HEAD、MIME、缺失资源、includes 快照和 rollback |
| @fastify/cookie + @fastify/jwt | 同一插件 scope 的装饰器、注册顺序、认证成功/失败、过期和多个 Set-Cookie；不得把 Node auth 说成对 Go 自动生效 |
| @fastify/cors + @fastify/helmet | 预检和真实响应；显式 OPTIONS 的所有权与 Gateway 合成 OPTIONS 的组合；伪造私有头不外泄 |
| @fastify/formbody + @fastify/multipart | urlencoded、multipart、原始请求体传递、边界、限额、上传取消和对应关闭 |
| @fastify/swagger + @fastify/swagger-ui | schema 采集顺序、自动生成的文档/UI/静态 routes、prefix 与跨 Go 冲突；当前未证明的规则拒绝并保留诊断 |
| 普通 Node 库 + 本地 Fastify plugin | 模块内创建回调、对象和连接；初始化调用 Go；ready 失败以及候选/旧代次 close 时各自释放 |

- [x] **先写失败验收。** 先实现每组最小真实 HTTP 场景，用当前静态路由契约观察生成路由失败；不能用 Fastify mock 替代 Gateway 公网链路，也不能仅将所有新 tests skip。
- [x] **每组独立完成一轮。** 安装已核验的精确 devDependencies，编写 fixture 和失败测试，运行并观察错误，再只修复 PolyRoute 造成的阻断。保留第三方原始 API、版本错误和资源路径诊断，不 fork Fastify 或复制插件机制。
- [x] **连接型 fixture。** 使用真实 Node 本地连接对象及可记录的关闭事件证明正常/失败/更新清理，不凭它宣称所有数据库驱动均兼容。外部数据库/Redis 的网络服务验收没有执行时明确记录该限制。
- [x] **更新矩阵。** 改插件、include、生成 routes 和依赖输入分别触发正确的 Node generation；只有 Go bridge/middleware/Go routes 改变才触发相应 Gateway rebuild。测试源资源删除、路由漂移、候选失败和 rollback 旧资源；不把普通 HTTP 测试外推为 WebSocket 支持。
- [x] **验证并提交。** node plugin compatibility、CLI discovery/bridge/middleware 和 Go fallback integration 全部通过；每组 fixture 可独立审查，提交 test: verify native Fastify extension compatibility。

## 任务 5：文档、打包与回归验收

- [x] README 展示省略 routes 的原生插件用法、显式 routes 的断言语义、Go bridge 调用和不可变资源 includes；用当前可运行代码验证示例，去掉过期的强制手写路由承诺。
- [x] 规格状态、AGENTS.md 的活动契约引用和 docs/progress.md 同步。兼容矩阵只标记实际跑过的包/版本/场景；npm 环境恢复、动态 import/任意 fs 跟踪和外部服务边界继续准确说明。
- [x] scripts/packages/install.mjs 在仓库外安装十包，配置一个无需静态 routes 的本地原生插件和一个有生成 routes 的社区插件，验证 build/start/Node-only update/rollback 与 bridge。
- [x] 顺序运行 pnpm check:structure、pnpm clean、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install、git diff --check；记录真实测试数量及平台。只在这些命令成功后声明本地验收完成。
- [x] 有子代理工具时，分别做规格符合性与代码质量审查，处理阻塞项并重新验证；提交 docs: document discovered routes and verified extension support。

## 验收完成条件

省略插件 routes 可用、静态已知冲突仍在写入前拒绝、实际冲突在发布前拒绝、最终目录不可变、正式启动和 rollback 严格核对、Go/Node 所有权保持、Node-only 复用 Gateway，以及上述代表性 fixtures 均有真实证据后，才将自动发现标为已实现。

若遇当前 Core 不支持的 pattern/constraints，只可增加被 fixtures 证明的独立语义或提供明确拒绝；不得删除检查、静默改变第三方路径，或放弃失败保留 active 的约束。

## 执行记录（2026-12-12）

- Core 实现稳定目录、自动 ID、显式声明保留、HEAD 与跨运行时所有权检查；Node 提供 discover/strict 模式和有界、绑定输入 identity 的启动消息。
- CLI 使用临时输入 generation 作发现快照，发现 child 退出后核对内容和源输入指纹，再构造最终目录、Node identity 与 Manifest。正式 startup/rollback 从最终路径加载并严格对账。
- 沿用现有 runtime/node.ts 和 supervisor 的私有启动协议，没有再增加第二个 discovery child 入口；新职责集中在 build/discovery.ts。Core、Node、CLI 各自保持原有所有权。
- @fastify/cors 的 OPTIONS * 先复现失败，再以 Core/Node/公网 fixtures 扩大支持范围，保留原始 pattern；Go 与非 OPTIONS star 仍拒绝。无需修改 Fastify。
- 真实社区插件十个精确版本及六项组合验收见 ../specs/2026-12-12-fastify-compatibility-results.md；未使用外部数据库或 Redis。
- 独立审查发现后置 onRoute 可改变早期采集值；添加失败回归后，以 ready 时重查注册引用拒绝 URL/method 改写和新增 constraints。定向复审通过，未发现修复内新阻塞项。桥 JSON 序列化钩子问题也经失败回归修复并复核。
- 完整回归暴露了配置对象与文件变化的输入确认竞态，补充配置对象参与指纹的独立失败回归后修复；进程验收等待发布通知再进行下一步，避免测试自身与发布收尾争用。
- 清理后 pnpm check:structure（133 个代码文件）、pnpm clean、pnpm build、pnpm typecheck、pnpm test（48 个文件、485 个用例）、pnpm verify:packages、pnpm verify:install 和 git diff --check 全部通过。仓库外十包安装后还验证无手写 routes 的 Static、开发模式资源更新复用 Gateway、rollback 旧资源与私有桥调用。
- 未查询远端 CI、推送、创建 PR 或发布 npm；性能优化保持后续范围。

# PolyRoute Preview PoC 验收矩阵

日期：2026-12-10

## 验收基线

- 一个应用可以同时包含 TypeScript、ReScript 和 Go 路由。TypeScript 与 ReScript 路由共用一个 Fastify Node 子进程；Go 路由编译进同一个 Go Gateway 进程。
- Go 源码变更会重建 Gateway 并允许短暂重启。仅 Node 侧变更不得触发 Gateway 重建或重启。
- 生成的 Go 路由包必须位于应用 Go module 内的有效、非点开头路径，例如 `polyroute_generated/routes/route_<goPackageKey>`；goPackageKey 由 Route ID 的 SHA-256 前缀派生。`.polyroute/` 只存缓存、清单和构建代次，不存生成的 Go 路由源码。
- 不改写 `go.mod` 或 `go.work`。路由映射须保留完整 Go package 和其 embed 文件，并验证 Go `internal` 包访问规则；绝对路径、越出 module 的路径、路径穿越和点开头目标均须拒绝。
- 构建期 Descriptor 与运行期 Manifest 是分开的产物。两者及其选中的产物必须能以 `generationId`、`gatewayArtifactId`、`nodeArtifactId`、`goRegistryId` 建立一致关联；运行期路由表与实际 router 注册结果必须一致。
- ReScript 的受支持源代码布局是本 PoC 的待判定结论。不得预设支持 `route.res`、现有模块导入或相对资源导入；只有矩阵证据通过后，才可提交并宣称支持该布局。

## Fixture

每轮从干净副本运行；fixture 保留其 ReScript 项目配置文件的原名和内容，不为 PoC 发明一套配置格式。下方目录树未列出该配置文件名，避免把特定工具链的文件名当成支持前提。

```text
fixtures/preview-poc/app/
  go.mod
  go.work
  package.json
  internal/
    guard/
      guard.go
  src/
    internal/
      audit/
        audit.go
    routes/
      users/
        me/route.ts
        [id]/route.go
        [id]/helper.go
        [id]/route_linux.go
        [id]/route_windows.go
        [id]/route_other.go
        [id]/assets/policy.json
      catalog/route.res
      catalog/format.js
      catalog/template.txt
      search/route.res
      go-health/route.go
    res_shared/
      Normalize.res
  .polyroute/
    cache/
    manifests/
    builds/
```

用例短名固定为：`ts.users-me`、`res.catalog`、`res.search`、`go.user-by-id`、`go.health`；这些短名仅用于矩阵说明，不预设 Manifest 中的 Route ID。对应路由为 `GET /profiles/me`、`GET /catalog`、`GET /search`、`GET /users/[id]`、`GET /go-health`。两个 ReScript 源文件都叫 `route.res`，但处于不同路由目录，且均导入现有的 `res_shared/Normalize.res`。`catalog/route.res` 导入相对 JS 模块 `./format.js`；该 JS helper 使用 `new URL('./template.txt', import.meta.url)` 读取同目录文本资源。Go `users/[id]` package 包含同目录 `helper.go`、embed 资源和 `internal/guard`、`src/internal/audit` 两处内部依赖。

fixture 的 module root 提供 `internal/guard`，`src/` 下提供 `internal/audit`；Go Handler 对两者的行为分别可观察。两处合法 internal roots 分别为 module root 与 `src/`，生成路由包必须放到更深的合法 `src/polyroute_generated/routes/` 下，并同时满足两者访问规则。测试前记录 `go.mod`、`go.work` 原始内容或校验值。`.polyroute/` 下三类目录用于验证缓存、清单和构建代次的归属；Go route package 生成于所属 module 内所有被导入 `internal` 包许可祖先的共同合法后代，并使用 `polyroute_generated/routes/route_<16位以上十六进制goPackageKey>/`；无 internal 依赖时以 module root 为允许根。goPackageKey 从 Route ID 确定性派生，不能直接把用户显式 Route ID 用作 Go 路径段。

## 执行约定

命令按意图执行，使用项目当前已有的 CLI 或 package scripts，不在此规定尚未确认的命令名称或参数。每轮记录实际执行的命令、退出状态、产物 ID、Gateway 构建与进程变化，以及 router 探测结果。

1. 将 fixture 复制到干净临时目录，记录 Go module/workspace 文件校验值和原始运行状态。
2. 以完整路由集合执行一次干净 preview 构建，检查 Descriptor、Manifest、Node 产物、Go registry、生成目录和 `.polyroute/` 内容。
3. 分别只改一条 Node 路由和一条 Go 路由，执行增量构建并记录产物 ID、Gateway 重建与重启情况。
4. 对每种路由通过同一应用入口探测方法、路径、响应和运行进程归属；再比较 Manifest 中的路由集合与 router 实际注册集合。
5. 执行 ReScript 布局各项测试，包括 clean build、incremental build、缓存命中与失效、配置加载和故意引入的源错误。
6. 通过无效 Go 映射触发构建失败，检查文件是否被写入、当前代次是否被切换；随后执行最近一次成功代次的回滚并重新探测。

## 验收矩阵

| ID | 场景与动作 | 通过标准 | 失败标准 / 处理 |
| --- | --- | --- | --- |
| P01 | 干净构建后探测五条混合语言路由 | 五条路由均可从同一应用入口访问；方法、路径和预期响应匹配；TS 与 ReScript 请求由同一个 Fastify 子进程处理，Go 请求由同一个 Gateway 进程处理 | 缺路由、重复注册、运行进程分叉或响应错误均失败 |
| P02 | 对比运行期 Manifest 路由条目与实际 router 注册结果 | 两边按路由 ID、方法和规范化路径比较后完全相等；无多余或遗漏条目 | 任一条目不一致、重复或生成了不属于当前代次的注册均失败 |
| P03 | 检查构建期 Descriptor 与运行期 Manifest | 两者是独立产物；当前代次的 `generationId`、`gatewayArtifactId`、`nodeArtifactId`、`goRegistryId` 可追溯且关联一致；运行时只消费 Manifest | Descriptor 被当作运行期 Manifest，或 ID 缺失、串代、引用不存在产物均失败 |
| P04 | 完整 Go route package 映射 | `go.user-by-id` 的完整源码 package、同目录 `helper.go`、平台 build-tag 文件和 `users/[id]/assets/policy.json` embed 资源均进入有效生成/构建映射；三个 CI OS 均选择对应 platform handler 并通过编译 | 只映射入口文件、遗漏 package 成员/资源/build tags、发生文件名扁平化碰撞或错误选中平台实现均失败 |
| P05 | Go module-root 与 nested `internal` 访问 | root `internal/guard` 和 `src/internal/audit` 都能从生成包合法导入并在运行探测中可观察；生成包位于两者共同允许的 `src/` 后代 | 生成位置越出任一允许范围、遗漏依赖或绕过 internal 检查均失败 |
| P06 | Go 生成位置与 `.polyroute/` 内容 | 生成包位于该路由所有 internal imports 允许根的共同合法后代；无 internal 时放 module root；goPackageKey 是合法稳定派生路径段；`.polyroute/` 仅含缓存、清单、构建代次 | 源码落入 `.polyroute/`、module 外、任一 internal root 范围外、直接使用显式 Route ID，或目标为点开头路径均失败 |
| P07 | 保护 Go module/workspace 文件 | 构建前后 `go.mod`、`go.work` 内容或校验值完全相同 | 任一文件被改写、移除或重建均失败 |
| P08 | 不安全映射输入：绝对路径、越出 module、路径穿越、点开头目标、goPackageKey 冲突 | 文件系统目标输入在写入目标文件和发布新代次前被拒绝；任意 Route ID 都只能经 SHA-256 派生成合法 goPackageKey；冲突在写入前拒绝；上一成功代次仍可运行 | 写入应用外、落入 `.polyroute/`、Route ID 被直接拼成路径、部分覆盖目标或发布了坏代次均失败 |
| P09 | 仅修改 TypeScript 或 ReScript 路由 | 生成新 Node 产物和对应代次；`goRegistryId` 与 `gatewayArtifactId` 保持不变；Gateway 不重建、不重启；Node 路由更新生效 | Gateway 构建/进程发生变化，或 Manifest 与 router 未同步更新均失败 |
| P10 | 仅修改 Go 路由 | Gateway 在同一应用进程边界内重建；允许短暂重启并在完成后恢复健康；`goRegistryId` 与 `gatewayArtifactId` 更新，未变更的 Node 产物保持原 ID | Gateway 未反映新 Go 行为、启动后不健康、Node 产物无故重建或 ID 串代均失败 |
| R01 | 两个不同目录下同名 `route.res` | 若源码投影 PoC 支持该布局，构建和运行能区分 `res.catalog`、`res.search` 且输出缓存不碰撞；否则改用 `route_<UniqueModuleName>.res` 后全套 R01-R06 通过 | 文件覆盖、无法区分、路由 ID 混淆或唯一名格式不符：ReScript 布局 gate 失败 |
| R02 | ReScript 路由导入已有 `res_shared/normalize.res` | 配置和解析能找到现有模块；导入行为在 clean 与 incremental build 中一致 | 要求复制/改写现有模块，或只在单一构建模式可用：ReScript 布局 gate 失败 |
| R03 | ReScript 相对 JS 导入和相对文本资源 | 相对路径按源文件位置解析，依赖进入对应 Node 产物并可在运行路由中观察 | 资源丢失、路径意外改基准、跨路由污染或缓存产物过期：ReScript 布局 gate 失败 |
| R04 | 使用 fixture 原有 ReScript 项目配置 | preview 使用该项目配置并解析 fixture 的源目录、模块和构建选项；不得依赖未声明的默认布局 | 忽略配置、要求隐式迁移配置或无法定位源文件：ReScript 布局 gate 失败 |
| R05 | ReScript incremental build 与缓存 | 首次 clean build 成功；无变化的重复构建可复用有效缓存；改动路由、现有模块、JS 导入或资源时正确失效；增量结果与对应 clean build 等价 | stale 输出、漏失效、无效缓存被复用或结果与 clean build 不同：ReScript 布局 gate 失败 |
| R06 | 引入 ReScript 源错误后构建 | 构建失败且诊断能定位到出错源文件和相关位置/上下文；失败代次不发布，最后成功代次仍可运行 | 错误被吞掉、诊断无法关联源文件、坏产物发布或当前可运行代次被破坏：ReScript 布局 gate 失败 |
| P11 | Node-only 更新后回滚到上一成功代次 | Manifest、Node artifact 回到同一旧代次；旧 `gatewayArtifactId` / `goRegistryId` 仍匹配；路由集合和探测恢复为旧行为 | 只回退部分 ID、Node 与 Manifest 不匹配或 Gateway identity 串代均失败 |
| P12 | Go 更新后回滚到上一成功代次 | Descriptor/Manifest、Node artifact、Gateway artifact 与 Go registry 共同指向同一已成功代次；Gateway 重启后行为恢复 | 仅切换 Manifest、引用被覆盖的 registry/binary、进程仍运行新版本或健康检查失败均失败 |
| P13 | 中途构建失败后的代次原子性 | 失败代次不成为当前代次；先前成功的 Descriptor、Manifest、Node artifact、Gateway artifact 与 Go registry 保持成组可用 | 任一部分产物提前生效或当前 ID 组合不完整均失败 |
| P14 | CLI→Gateway reload control plane | control listener 仅绑定 loopback；随机控制令牌缺失/错误、外部请求 Header 伪造、Manifest 越出 build root、Node readiness/Artifact ID 错误或 registry 不匹配时拒绝切换；reload 确认携带实际 `generationId`、`gatewayArtifactId` 和 `goRegistryId` | 任一拒绝情形修改了 active 路由表，control listener 对公网可达，或错误返回成功均失败 |
| P15 | Node-only reload 事务中 Gateway reload/pointer 的故障恢复 | Gateway reload 成功但 current pointer 写失败时，Gateway 回到旧 Manifest 且旧 Node 保持运行；提交前 Gateway crash/restart 后从旧 current generation 加载旧 Manifest 和旧 Node；generation、Node artifact 和路由表一致 | 只切换进程内路由或只切换指针、旧 Node 被提前关闭、恢复后 ID 不一致均失败 |
| P16 | Go-only Gateway dispatch with Fastify fallback | GET /profiles/me reaches the Node handler through Fastify; GET /users/42 is selected and executed by Go with id=42; a more-specific or equally-specific Node route overlapping a Go route is rejected before publication | Node requests are selected twice, Go shadows a more-specific Node route, or an ambiguous overlap is published |
| P17 | Native routing and HTTP method behavior | Fastify owns Node route priority and params; Gateway owns Go route priority and PathValue params; Node router miss 404/405 merges Go Allow methods, while handler/plugin 404/405 is preserved; HEAD fallback, explicit HEAD/OPTIONS, case, trailing slash and URL decoding match their runtime contracts | Cross-Runtime ownership differs from Core, handler errors change runtime, or URL validation differs from the documented Gateway boundary |
| P18 | Go cgo 首版限制 | Go source 中出现 `import "C"` 时，在 staging 写入前报出 route source 和“preview 不支持 cgo”；active generation 不变 | 复制部分源码、尝试运行未知平台 C compiler 或发布坏 generation 均失败 |

## ReScript 布局判定

R01–R06 全部通过后，才能将本 fixture 的 ReScript 源布局判定为受支持，并记录实际验证过的目录形状、项目配置、导入方式和缓存行为。任一项失败，则当前布局不受支持；需根据失败证据确定明确的源目录约束或修改布局后重跑完整 ReScript gate。不得从单次成功编译推断相对导入、资源、增量构建或错误诊断也已受支持。

PoC 结果记录每项矩阵的通过/失败、实际命令、关键产物 ID、观察到的构建/进程变化，以及失败项的证据。未执行或没有证据的项目不得标为通过。

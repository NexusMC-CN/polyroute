# PolyRoute 构建管线安全设计

> 2026-12-11：本设计已落地，包含实际编译范围验证、独立 staging、静态 CommonJS 闭包和 Gateway limits；回归证据见 docs/progress.md。下文背景描述加固前状态。

## 背景与范围

当前源码仍有三个可复现的边界问题：路由扫描遍历整个应用后才筛选 `routesDir`；Go generated package 依赖正常返回路径中的 `finally` 清理，进程被强制终止后固定目标路径会挡住下一次构建；Node artifact closure 追踪 ESM 静态模块导入和字面量 `new URL(..., import.meta.url)`，但不发现 CommonJS 相对 `require()`。Gateway 的请求体限制 1 MiB、请求处理 deadline 30 秒，目前是硬编码值。

截图中的建议是问题证据，不作为实现指令。尤其 Go `internal` 可见性约束明确禁止把路由 package 移到 `.polyroute`。生成 staging 必须保留在 Go module 内、所有相关 `internal` imports 共同允许的位置。ReScript 文件名唯一性则继续以项目实际编译源码为边界，不能把约束缩小到 `routesDir`。

## 路由发现与 ReScript 验证

autoload 将 `projectRoot` 与 `routesDir` 规范化并验证 containment，再只遍历 `routesDir` 的 realpath 树。routes tree 内的 symlink 继续显式拒绝；项目中其他目录的 symlink、错误命名 `.res` 文件和辅助源码不参与路由扫描，也不导致路由扫描失败。

scanner 只对 `routesDir` 内被发现的 ReScript 路由执行 `route_<UniqueModuleName>.res` 命名验证。编译适配器继续运行用户配置的 `rescript.json`，再根据 compiler 记录的 source directories 和确实生成的 `.cmj` 文件确定已编译源码。它对每条已编译 ReScript 路由验证 route module 名，并与全部实际编译 module 名比较冲突。未包含在 `rescript.json` `sources` 范围或未被编译的项目其他 `.res` 文件不会触发路由名规则；编译范围内与路由 module 冲突的源码仍会报告两个路径。编译器已经排除的 ReScript route 在发布前明确失败。

此边界沿用现有 ReScript 12.3 PoC 的真实输出发现，不由 scanner 自行解析另一份近似的 `sources` 规则。ReScript `sources` 明确指定编译目录，`subdirs` 控制是否递归。[ReScript build configuration](https://rescript-lang.org/docs/manual/build-configuration/)

## Go generated package staging

每次 Gateway 构建创建独立、不可预测且经路径校验的 `buildId`。对每个路由模块，沿用现有 `allowedRoot` 计算，并在其下生成：

```text
<allowedRoot>/polyroute_generated/staging/<buildId>/routes/<goPackageKey>/
```

Gateway 生成文件位于 Gateway module 自身的同一 build staging namespace。`allowedRoot` 仍由 route package 实际导入的所有 `internal` 目录约束决定；不放宽 symlink 检查、目录段验证、`goPackageKey` 派生或 `go.mod` / `go.work` 不变约束。staging ID 不写入用户 Route ID、runtime Manifest 或逻辑 route identity。

普通构建失败和成功收尾均只删除本次构建已记录的 staging directories。进程被强制终止时可能遗留唯一目录，但后续构建分配新的 build ID，不会因同一个 `goPackageKey` 路径已经存在而失败。启动时不遍历并删除全部 staging，以免误删另一个并行或仍在进行的构建。残留清理只有在存在可验证的 owner lease 时才可作为后续改进。

## Node 相对依赖收集边界

Node closure 增加对源码 AST 中静态相对 CommonJS `require()` 的发现，继续支持 ESM 静态与静态字符串动态 import、字面量 `new URL(..., import.meta.url)` 资源和 Node 内置模块。相对 JS/CJS/MJS 目标及引用资源按 generation immutable artifact 收集，包含影响模块语义的 package metadata，并纳入输入指纹；缺失输入以显式 missing state 进入 fingerprint，删除和恢复也会被观察到。

裸 npm package specifier 继续由应用现有 `node_modules` 解析，依赖 lockfile/package metadata 的变化触发 Node fingerprint。此功能不声称可从静态源码完整发现任意计算出的 import/require 名称、运行时 `fs` 路径、`process.cwd()` 路径、原生 addon 或插件自身运行时下载的代码。静态依赖无法定位时提供带源文件的构建错误；文档列出已验证格式与剩余限制。

## Gateway 请求上限

配置增加 `gateway.maxRequestBodyBytes` 和 `gateway.requestTimeoutMs`。默认仍为 1 MiB 和 30 秒，以保留当前行为。两项必须是正的安全整数并受显式最大值约束；invalid config 在写候选 generation 或启动 Gateway 之前拒绝。Gateway 使用同一配置限制 Go handler 与 Node proxy 请求，不改变内部 health/control listener 的独立超时和 token 语义。相关配置进入 Gateway input identity，因而数值变化会正常重建 Gateway；Node-only 变化仍复用原 Gateway。

`maxRequestBodyBytes` 范围为 1 至 2,147,483,647 字节；`requestTimeoutMs` 范围为 1 至 3,600,000 毫秒。它们不改变公网 header 上限，也不修改 control plane 自身的最大 body 和 deadline。

## 验收门槛

- 在 `routesDir` 外创建坏命名 `.res` 与 symlink，扫描结果不受影响；在 `routesDir` 中的 symlink 仍明确报错。
- 只对 ReScript 编译器确实选择的源码检查路由命名与 module 冲突；编译器排除的 route 明确拒绝。
- 在两个不同的 `internal` 允许根下 staged route packages，并运行 Go build 验证其 import paths 同时合法；预检、复制和 go build 失败清理当前 build staging；遗留 build ID 不阻塞新的 ID；并行构建互不删除 staging。
- ESM 和 CommonJS 本地静态依赖变化都触发 Node 更新，生成 JS 文件的修改本身不触发更新；缺失和动态引用边界有清晰诊断。
- 默认 Gateway limits 保持原值；自定义 body limit 和 timeout 同时对 Go/Node 请求生效，输入变化触发 Gateway identity 更新。
- `pnpm check:structure`、十包 build/typecheck/test 与包文件验证继续通过。远端 CI 账单限制属于环境门槛，不用空 job 结果替代跨平台证据。

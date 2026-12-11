# ReScript 源码映射 PoC 结果

日期：2026-12-10。任务：实现计划任务 4；对应布局 gate R01–R06。

## 结论

首版采用 `route_<UniqueModuleName>.res`，其中 `<UniqueModuleName>` 必须以大写 ASCII 字母开头，后续只含 ASCII 字母、数字或下划线，并在整个 ReScript project 内唯一。路由留在原目录，目录单独决定 URL。拒绝普通 `route.res`、重复的唯一模块名，以及会与项目现有模块冲突的名称。

两个不同目录的 `route.res` 在官方 ReScript 12.3.1 下构建失败，二者均被识别为 `Route`。把源码改名并移动到统一生成目录的候选方案可以编译，但未改写的相对 JS import 在 Node 加载时失败。因此本 PoC 不将同名源码投影判为支持，不对用户源码做 import 重写；选择已经通过完整 gate 的唯一名布局。

这里验证的是独立 fixture 和测试侧构建边界，正式 adapter、通用依赖闭包扫描、CLI 发布事务及跨平台 CI 仍由后续任务实现。统一生成目录的失败也不代表所有可能的源码投影方案都已被穷尽。

## 环境和复现

实测环境：Windows x64、Node `v24.13.0`、pnpm `11.25.0`、ReScript `12.3.1`、Vitest `5.1.2`。使用仓库已锁定的 compiler，没有安装另一个版本，也没有改写根依赖或 lockfile。

在仓库根目录运行：

```text
pnpm exec rescript --version
pnpm --dir fixtures/rescript-mapping exec rescript build
pnpm --filter @nexusmc/polyroute-rescript test -- mapping-poc.test.ts
pnpm --filter @nexusmc/polyroute-rescript test -- mapping-poc.test.ts --reporter=verbose --silent=false
```

第一个命令退出 0，输出 `rescript 12.3.1`。第二个命令是故意保留的负例，退出 1：

```text
Could not initialize build: Duplicate module name: Route. Found in src\routes\posts\route.res and src\routes\users\route.res. Rename one of these files.
```

两个测试命令均执行实际 compiler 和独立 Node loader；最终聚焦用例共 17 项，全部通过。测试复制 fixture 到独立临时目录，在副本中把两个源文件分别命名为 `route_UsersRoute.res`、`route_PostsRoute.res`。原始 fixture 保留双 `route.res` 负例。测试完成后只删除经过路径检查的自身临时目录。

## Fixture 配置和运行结果

fixture 保留自身 `rescript.json`：

```json
{
  "name": "polyroute-rescript-mapping-poc",
  "sources": [{ "dir": "src", "subdirs": true }],
  "package-specs": { "module": "esmodule", "in-source": true },
  "suffix": ".res.mjs"
}
```

两个路由都调用项目现有的 `src/Shared.res`。Users 路由从 `../../js/local-helper.js` 读取本机 JS 导出；Posts 路由通过同一 helper 使用 `new URL('../assets/schema.json', import.meta.url)` 和 `new URL('../assets/template.txt', import.meta.url)` 读取 JSON 与文本资源。Node 在新的进程中加载产物并得到：

```json
["shared:users-local", "shared:posts-resource:posts-template"]
```

受支持布局的实际 emitted entries 是：

```text
src/Shared.res.mjs
src/routes/users/route_UsersRoute.res.mjs
src/routes/posts/route_PostsRoute.res.mjs
```

实际 emitted Users entry 包含 `../../Shared.res.mjs` 和 `../../js/local-helper.js`，JS import 基准是原源码旁的 emitted entry 所在目录。helper 自己的资源 URL 仍以 helper 的 `import.meta.url` 为基准。fixture 编译不生成 `.map`，产物也没有 `sourceMappingURL`；没有据此宣称已验证 source map 配置。

候选映射将两个源文件移至 `src/polyroute_generated/Route_Users_ab12.res` 和 `Route_Posts_cd34.res`，保留配置及所有源码 import 字符串。compiler 退出 0，但 Node 报 `ERR_MODULE_NOT_FOUND`，查找的是项目根下不存在的 `js/local-helper.js`。该候选在 R03 失败，未用路径重写掩盖失败。

## 编译入口发现

在成功构建的临时项目内实际执行：

```text
node <repository>/node_modules/rescript/cli/rescript.js compiler-args src/routes/users/route_UsersRoute.res
```

compiler 返回 JSON，其 `compiler_args` 中包含：

```json
["-bs-package-output", "esmodule:src\\routes\\users:.res.mjs"]
```

测试侧入口发现读取该 JSON 的 `-bs-package-output`，验证格式为 ESM、输出目录与源文件目录相同，再组合该目录、原文件 stem 和 compiler 返回的后缀，并检查真实文件存在。此算法只验证了无 namespace、原目录 ESM 输出这一边界。

另一个独立临时项目只把自己配置的 suffix 改为 `.poc.mjs`；compiler 实际输出 `route_UsersRoute.poc.mjs`、`route_PostsRoute.poc.mjs` 和 `Shared.poc.mjs`，同样加载成功。后续 adapter 必须记录 compiler 返回的 entry，不能把 `.js` 或 `.res.mjs` 当成不变约定。CommonJS、多种输出配置、namespace、out-of-source 输出尚未进入本次支持证据。

## 增量、缓存和资源

实测缓存包括 `lib/bs/src/.../*.cmi`、`*.cmj`、`*.ast`、`*.cmt`，以及 `lib/ocaml/route_UsersRoute.cmi`、`route_UsersRoute.cmj` 等兼容产物。测试检查实际文件摘要和修改时间，并从全新 Node 进程观察行为。

| 动作 | compiler 实际摘要 | Node 结果及验证 |
| --- | --- | --- |
| 无修改再次构建 | `Parsed 0 source files`、`Compiled 0 modules` | 两路由 JS、`.cmi` 和 `.cmj` 摘要及修改时间不变 |
| 只给 Users 的返回值追加 `:edited` | `Parsed 1 source files`、`Compiled 1 modules` | Users emitted JS 摘要变化；Posts emitted JS 和两处缓存摘要及修改时间不变；只有 Users 返回值变化 |
| 把 Shared 的前缀改为 `shared-v2:` | `Parsed 1 source files`、`Compiled 1 modules` | Shared emitted JS 摘要变化，两个路由均返回新前缀 |
| 修改 JS helper 的 Users 字符串 | `Parsed 0 source files`、`Compiled 2 modules` | Users 新行为生效；Users `.cmj` 内容及修改时间不变 |
| 修改 JSON label | `Parsed 0 source files`、`Compiled 0 modules` | Posts 返回新 JSON label |
| 修改文本资源 | `Parsed 0 source files`、`Compiled 0 modules` | Posts 返回新文本内容 |

本次路由 body 编辑之后 Users `.cmi`/`.cmj` 也未变化；不把所有 body 变化都必须改写 `.cmj` 作为编译器行为假设。缓存复用的判断同时依靠编译日志、未变路由文件和执行结果。

测试在修改路由后以及共享代码、JS、资源全部修改后，分别执行 `rescript clean` 再 `rescript build`。对应 clean 与 incremental emitted JS 字节相同，Node 返回值相同。

ReScript compiler 不负责把任意 JS/资源内容变更表示成 `.cmj` 变化。正式 Node artifact 的缓存输入必须包括 JS helper 和其资源闭包；只检查 `.cmj` 会漏掉本 fixture 的 JSON/文本变化。

测试侧用一个明确列出的 fixture 文件闭包创建不可变产物副本，保持目录结构；并计算涵盖项目配置、路由、Shared、emitted JS、JS helper、JSON 和文本内容的 PoC digest。该 digest 仅用于本次失效实验，尚不是包含完整 lockfile、工具链和生产构建输入的 `nodeArtifactId`。一次实测 digest 如下：

| 状态 | PoC SHA-256 |
| --- | --- |
| 初始 | `a19ea88ec92b32847fc69155cb9451ec5baa3db4fd94df747427dba948545313` |
| Shared 修改后 | `c10c0e79096d535e93b5fd6d509f4c31787df4ed2ba1e5ca309e0f00afea2913` |
| JS 修改后 | `1d27f2eb21ed14f81414424acc21ee42431f1e76a3fed6fc31e20912d295c52f` |
| JSON 修改后 | `e99aa9c6f60a0536981250f8ba87862ef36e3a6b4aad13d921c06c4e4991b0c9` |
| 文本修改后 | `701c06799c356c22e3292ba496bfb440a77034de079665bf24bf43e22a446ef1` |

新副本返回新 Shared/JS/JSON/文本内容，旧副本仍返回原始内容。此证据验证 fixture 已知闭包的复制和缓存输入要求，不宣称已经实现任意项目的通用依赖收集。

## 错误和名称约束

在原始唯一名源文件中把 `Shared.decorate(getLabel())` 改为 `Shared.decorate(123)`，compiler 退出 1，并包含原文件位置和源码上下文：

```text
.../src/routes/users/route_UsersRoute.res:4:33-35
4 │ let get = () => Shared.decorate(123)
This has type: int
But this function argument is expecting: string
```

测试拒绝将失败 build 传给产物复制步骤，确认没有创建失败副本，并再次执行上一个成功副本。旧文件摘要、修改时间、路由输出保持不变。正式 CLI 的 active-generation 发布事务尚未由本 PoC 实现或测试。

`packages/rescript/test/support/route-name-contract.ts` 是测试侧 acceptance helper，检查格式、全项目唯一名及实际 compiler module 冲突；它没有被导出为生产 adapter。非法名测试覆盖 `route.res`、`route_catalog.res`、`route_9Catalog.res`、`route_Catalog-route.res` 和 `route_.res`。重复名测试覆盖另一条同名路由、`Route_UsersRoute.res` compiler module 冲突及 `UsersRoute.res` 唯一名冲突。另一个实际 compiler 用例确认重复 `route_UsersRoute.res` 失败并同时报告两条源路径。

## Gate 判定

| Gate | 原始双 `route.res` / 生成根目录候选 | 唯一名、原目录布局 |
| --- | --- | --- |
| R01 模块身份 | 原始布局失败：Duplicate module `Route` | 通过：两模块可区分；重复模块有明确错误 |
| R02 现有 ReScript 模块 | 生成目录候选可编译 Shared；不据此判定整个候选通过 | 通过：clean/incremental 均能调用 Shared，Shared 修改生效 |
| R03 相对 JS 和资源 | 生成目录候选失败：Node `ERR_MODULE_NOT_FOUND` | 通过：相对 JS、JSON、文本可观察且已复制副本保留路径 |
| R04 项目配置 | 候选实验未改配置，但 R03 已失败 | 通过：配置字节保持不变；独立后缀实验也通过 |
| R05 增量和缓存 | 不在失败候选上宣称通过 | 通过：无变化复用、单路由隔离、共享/JS/资源失效、clean 等价 |
| R06 源错误和最后成功产物 | 不在失败候选上宣称通过 | 通过：原文件/行列诊断、失败副本拒绝、旧副本可执行；限于测试 helper |

下一步生产实现应强制本次唯一名边界，直接构建用户项目并保留配置与目录语义；发现能力超出以上证据的配置时先给出有源文件上下文的构建错误。不要把这次结果扩大为同名投影、通用资源扫描、source map 或跨平台 CI 已通过。

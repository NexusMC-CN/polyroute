# Go 命名 catch-all 实现计划

> **面向 AI 代理的工作者：** 使用任务驱动开发和 TDD，按顺序实现并审查。

**目标：** Go `files/[...path]/route.go` 支持一次捕获多个路径段，并通过 `r.PathValue("path")` 暴露。

**架构：** Core 解析目录并验证带可选 catchAllParam 的 Go 合约；CLI 全程保留 metadata；Gateway 编译冻结并执行捕获。

**技术栈：** TypeScript、Go net/http、Vitest、现有 Core wildcard 所有权规则。

## 全局约束

以 `docs/superpowers/specs/2026-12-13-go-catchall-design.md` 为已确认的范围。仅末尾、至少一个非空段；完整真实模块映射，不改用户 Go 配置。命名 metadata 参与 identity 和 compiled registry 校验，Node-only 更新不可丢失。

## Task 1: Core 和扫描合约

**文件：** Core path/descriptor/manifest 及对应测试；Autoload scan 和对应测试。

- [x] 先写 `parseRouteDirectory('files/[...path]', {catchAll:true})` 期望 path `/files/*`、命名 wildcard segment 的失败测试。加非法位置、重复名、未开启时拒绝。
- [x] 添加 Go Manifest 携带 catchAllParam 的 roundtrip 和非法 metadata 测试；无 metadata 的 wildcard 仍拒绝。
- [x] 最小实现显式目录选项、Go-only 可选 schema 字段和必要的 optional schema 校验。
- [x] Autoload 仅 Go 开启 catchAll，发现结果与 Descriptor 传递字段；加同形 catch-all 冲突和更具体 Node 所有权拒绝测试。
- [x] 跑 Core、Autoload 测试和 typecheck，记录红绿证据后提交。

```ts
expect(parseRouteDirectory('files/[...path]', {catchAll:true})).toEqual({
  path: '/files/*', segments: [{kind:'static',value:'files'},{kind:'wildcard',name:'path'}],
})
```

## Task 2: Gateway 与 CLI 完整链路

**文件：** Go gateway generate/main 模板、CLI build app、Go runtime 集成、CLI command 集成测试。

- [x] 先写真实 CLI fixture：`files/[...path]/route.go` 返回 `r.PathValue("path")`；`/files/a/b` 预期 `a/b`。运行观察编译/manifest/matcher 任一未实现层失败。
- [x] GatewayGoRoute/identity/compiledRoute 保存 catchAllParam；Go shape 校验只允许命名 wildcard 使用该字段，loadState 冻结比较它。
- [x] matcher 支持末尾 wildcard，仅非空余段，一次解码后连接；排序显式 static/param/wildcard。
- [x] CLI 的构建、Manifest、Node-only 复用和指纹传递 metadata。
- [x] 公网断言静态/单段优先、编码分隔符拒绝、单次解码、HEAD/OPTIONS、多个单段参数加 catch-all；冻结校验拒绝篡改名字。
- [x] 更新 README、AGENTS 当前范围和 progress；运行定向及全量检查，提交结果。

```go
func GET(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.PathValue("path"))) }
```

## 验证与交付

`pnpm check:structure`、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install` 全部确认退出码；Windows 本地证据与未运行平台明确区分。不自动发布或合并。


## 执行记录

2026-12-13：Core、扫描、Gateway 冻结捕获名、CLI 初始/复用链路和真实安装验收完成。定向公网 5 项通过；最终 CLI 整包 136 通过、1 网络用例默认跳过。最终逐包共 77 文件、738 通过、1 跳过。一次全量复跑中的首次启动 fetch failed 未稳定复现，按 docs/progress.md 记录，不声称修复或推断其根因。

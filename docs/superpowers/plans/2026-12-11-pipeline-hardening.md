# 构建管线安全加固实现计划

> 按已确认的 `2026-12-11-preview-build-pipeline-hardening-design.md` 继续实现；使用现有隔离分支，保留上一轮 Fastify 改动。各任务先记录失败测试，再实现并回归。

**目标：** 完成路由扫描边界、Go 构建隔离、CommonJS 依赖闭包和 Gateway 可配置请求上限。

**架构：** scanner 仅遍历路由树；ReScript module 检查使用编译器实际输入；Go 在 owning module 的合法 internal 根下使用独立 staging namespace；Node closure 静态发现本地引用；Gateway limits 参与 artifact identity。

**技术栈：** TypeScript、Node 24、ReScript 12.3、Go 1.26、Fastify 5、Vitest。

## 任务 1：扫描与 ReScript 编译边界

- [x] 在 `packages/autoload/test/route/scan.test.ts` 增加路由树外坏命名源码和 symlink 不影响扫描的失败测试；保持树内 symlink 拒绝及 module 重名测试。
- [x] 执行 `pnpm --filter @nexusmc/polyroute-autoload test`，确认失败源于扫描越界。
- [x] 修改 `packages/autoload/src/route/scan.ts` 只遍历已验证 routesDir；在 `packages/rescript/src/build/index.ts` 根据 compiler 记录的 compiledSources 检查完整编译范围的 module 冲突。
- [x] 在 `packages/rescript/test/build/index.test.ts` 验证编译范围内冲突拒绝和编译范围外源码忽略，运行两个包测试。

## 任务 2：Go 独立 staging

- [x] 在 `packages/go/test/package/map.test.ts` 验证同一输入连续/并行映射获得不同路径，清理一个映射不影响另一个，internal import 仍能真实编译。
- [x] 执行 Go 定向测试并确认当前固定目标路径使重复映射失败。
- [x] 修改 `packages/go/src/package/map.ts` 和 `packages/go/src/gateway/generate.ts`，为每次构建分配安全随机 buildId，保留合法 module/import 路径及先验证后写入规则。
- [x] 验证成功、复制失败、编译失败只清理本次 namespace，遗留目录不阻塞新构建。

## 任务 3：CommonJS 本地依赖

- [x] 在 `packages/cli/test/build/artifact.test.ts` 用真实 CJS fixture 验证 require 链、JSON、无扩展名/目录模块、digest 和缺失输入诊断；确认当前 closure 遗漏依赖。
- [x] 修改 `packages/cli/src/build/artifact.ts` 通过 AST 收集静态相对 require，不执行应用模块；保留 ESM 与 URL 资源。
- [x] 运行 CLI artifact 与 inputs 定向回归，确认手写依赖变化及删除/恢复被跟踪。

## 任务 4：Gateway 请求上限与交付

- [x] 在 CLI config 测试和 Go Gateway 集成测试先验证 defaults、非法值、Go/Node body limit、timeout、identity。
- [x] 增加 gateway.maxRequestBodyBytes（1..2147483647）与 gateway.requestTimeoutMs（1..3600000），贯通 config、identity、Go 模板，不修改内部 control listener。
- [x] 执行 `pnpm check:structure`、`pnpm clean`、`pnpm build`、`pnpm typecheck`、`pnpm --workspace-concurrency=1 -r test`、`pnpm verify:packages` 和 `git diff --check`。
- [x] 更新 README 和 progress 的实测结论；审查全部改动后提交推送，创建草稿 PR 并核实 GitHub Actions 实际状态。

## 任务 5：完成原预览的独立安装验收

- [x] 先验证 init 缺少本地编译器和 CLI scripts 的失败测试，再补齐新项目 package manifest，保留已有文件。
- [x] 为嵌入 Fastify 的嵌套 prefix、根路径 HEAD 和 onClose 编写失败测试，并修复前缀下 Manifest 对账。
- [x] 执行 pnpm verify:install：十包真实 pnpm pack，临时独立目录 npm install，验证公开入口、init/build/start 和三语言 HTTP。
- [x] CI 统一使用顺序测试并增加真实独立安装验收步骤。

## 本地最终验收（2026-12-11）

pnpm test：33 个文件、382 个用例通过。pnpm clean、pnpm build、pnpm typecheck、pnpm check:structure（107 文件）、pnpm verify:packages 和 pnpm verify:install 均通过。安全边界与 prefix/条件导出问题均先重现失败，再实现修复。

本阶段已通过 PR #3 合入 main，合并提交为 fc4c098（2026-12-11）。上述 382 个用例为本阶段验收记录；后续自动 OPTIONS 回归与最新本地、远端状态见 docs/progress.md。最新已完成运行的 Windows、Linux、macOS 均因 GitHub 账号账单/支出限制未能启动，三个任务均为 0 steps；跨平台验收与 npm publish 不记为完成。

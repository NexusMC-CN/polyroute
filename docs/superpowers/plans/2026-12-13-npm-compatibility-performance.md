# npm 兼容性与基础性能修复计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 逐任务实现，每个任务进行规格与代码质量审查。

**状态：** 已完成本轮实现、审查和本机验收。详细结果见[兼容性验收](../specs/2026-12-13-npm-compatibility-results.md)与[连接池对照](../specs/2026-12-13-gateway-pool-results.md)。

**目标：** 修复已确认的 npm 接入、代理请求语义与 Runtime 合同缺陷，并用测量改善 Gateway 到 Node 的基础连接性能。

**架构：** 保留 Fastify 原生注册和 Node 原生包加载。修复位于 CLI 本地模块收集、Gateway 代理及私有 Runtime 的各自拥有边界；性能先改善有界连接复用，再依据测量定位剩余开销。

**技术栈：** Node 24、TypeScript、Fastify 5、Go 1.26、Vitest。

## 全局约束

- 不修改第三方 npm 源码、用户 go.mod/go.work；不删除 Go/Node 所有权检查。
- 使用当前隔离分支，先测试失败再实现；报告 red/green 命令及实际结果。
- 每个任务只提交自己负责的文件，禁止覆盖其他人的修改。
- 基准不外推到原 ECS 环境，不伪造外部服务或跨平台通过。
- 用户已授权扩大原生高级路由兼容，同时继续阻止跨语言遮蔽。

## Task 1: 本地 CommonJS 产物解析

**文件：** `packages/cli/src/build/artifact.ts`、`dependencies.ts`，`packages/cli/test/build/artifact.test.ts`。

- [x] 新增实际执行 staged 模块的回归：`require('./data')` 且 `data/package.json` main 为 `value.json`；main 为 `../value.cjs`；合法 CJS 重名参数和 `await` 变量；ESM 不接受 script-only 语法。
- [x] 运行 `pnpm exec vitest run packages/cli/test/build/artifact.test.ts`，确认遗漏 metadata / 误用严格解析导致失败。
- [x] 根据文件类型及最近 package type 选择正确 parse 模式；require 解析保留中间目录 metadata，而非只沿最终目标向上采集。不执行模块来发现依赖。
- [x] 重跑 artifact、plugin load 和 CLI discovery 测试；记录输出并提交。

```js
// 必须验证复制后行为，而非仅断言文件清单。
assert.equal(requireFromOriginal('./entry.cjs').value, 42)
assert.equal(requireFromStaged('./entry.cjs').value, 42)
```

## Task 2: 请求来源与连接复用

**文件：** `packages/go/templates/gateway/main.go`、`packages/node/src/runtime/create.ts`、`packages/go/test/gateway/fallback.integration.test.ts`，必要时新建 `packages/go/test/gateway/proxy.test.ts`。

- [x] 添加 Host/客户端地址真实公网回归；发压连接指定 `localAddress: '127.0.0.2'`，Host 为 `public.example.test:12345`，并伪造 X-Forwarded-* 验证 Gateway 覆盖。
- [x] 添加并发波次连接复用回归，证明第二波不再大量建连；先在当前默认 pool=2 确认失败。
- [x] 保留 Host，调用标准代理来源生成；managed Runtime 仅信任 loopback，嵌入模式不改变宿主策略。配置 `MaxIdleConnsPerHost: 512`、`MaxIdleConns: 1024`，保留 30 秒空闲回收和活动并发。
- [x] 运行代理、limits、middleware 和 streaming 相关测试；检查私有头、OPTIONS、错误状态、deadline、更新后上游绑定，记录后提交。

```go
MaxIdleConns: 1024,
MaxIdleConnsPerHost: 512,
IdleConnTimeout: 30 * time.Second,
```

## Task 3: Runtime 路由合同

**文件：** `packages/node/src/runtime/create.ts`、`packages/node/test/route/catalog.test.ts`、`semantics.test.ts`、`packages/node/test/plugin/index.test.ts`。

- [x] 添加 `/caf%40` 的 GET/POST/OPTIONS 与主动 callNotFound 回归，以及 strict 模式后置 URL/method 修改拒绝回归。
- [x] 运行 `pnpm exec vitest run packages/node/test/route packages/node/test/plugin`，观察上述回归失败。
- [x] miss lookup 使用 `normalizeRoutingUrl`，严格启动也验证后置 route mutation；不得改变原始 URL、prefix root aliases 或原生 scope。
- [x] 重跑同一组及 CLI compatibility/discovery，记录后提交。

```ts
const url = normalizeRoutingUrl(request.url)
// 与正常路由匹配使用相同 URL，不修改 request.raw.url。
```

## Task 4: 可重复基础性能对照

**文件：** 新增 `scripts/gateway/benchmark.mjs` 与相关小型 fixture/metrics 文件；新增结果文档 `docs/superpowers/specs/2026-12-13-gateway-pool-results.md`。

- [x] 使用真实 Fastify 与生成 Gateway，同一个 Node 进程和响应，A/B 唯一 transport 差异为 per-host idle pool=2/512；客户端固定长连接与并发档位。
- [x] 至少记录 64、256、512 并发，每档预热与三次短测，保存 QPS、P50/P99、错误、Node accepted connections 和事件循环延迟；记录 pool 对比与源码状态。
- [x] 自动校验响应内容与计数完整；以 `--smoke` 验证脚本成功与清理，不将机器相关 QPS 做为单元测试门槛。
- [x] 分析 Bridge admission/response释放；若无确定缺陷，文档保留过载边界，不调大限制。
- [x] 全套结构、构建、类型、测试与打包验收，最终审查后记录结论。

```sh
node scripts/gateway/benchmark.mjs --smoke
node scripts/gateway/benchmark.mjs --concurrencies=64,256,512 --trials=3 --duration-ms=3000
pnpm check:structure
pnpm build
pnpm typecheck
pnpm test
pnpm verify:packages
```

## Task 5: Fastify 原生高级路由

**文件：** Core route native/catalog/manifest/conflict、Node runtime create、Go Gateway Manifest 验证及 CLI 公开兼容测试。

- [x] 先添加失败测试：可选参数、regex、同段多参数、Host 字符串/正则、同路径不同版本、TRACE/QUERY；冻结条件变化拒绝，Go 遮蔽拒绝，Node wildcard 与具体 Go 保持允许。
- [x] 为 Node catalog/Manifest 加入可序列化 Host/version constraints；正则仅保存 source/flags，不执行用户自定义序列化钩子。身份包含条件，原始无条件身份保持稳定。
- [x] Node pattern 原样保留，由 Fastify 自身 boot 校验和匹配。Core 对高级 pattern 构造保守覆盖路径，只用于跨运行时检查，不改写实际路由。Gateway 不匹配 Node pattern。
- [x] Runtime 的 onRoute、身份关联、冻结比较、HEAD aliases 和 method miss 查找包含条件；自定义 strategy 未形成可冻结契约时明确拒绝。
- [x] 使用真实公网 Gateway 验证 Host/version 选择和高级路径，启动及 rollback 验证冻结一致；更新 README 原生包接入示例与明确边界。

```ts
// 同 URL 两个版本必须在发现、Manifest、启动与回滚中保持区分。
app.get('/versioned', { constraints: { version: '1.0.0' } }, async () => 'v1')
app.get('/versioned', { constraints: { version: '2.0.0' } }, async () => 'v2')
```

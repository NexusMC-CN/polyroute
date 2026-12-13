# npm 兼容修复与验收

2026-12-13，基线 `80977b2`，Windows 11、Node 24.13.0、Go 1.26.3、Fastify 5.12.8。此次不修改第三方 npm 源码，不承诺任意第三方包及平台无条件兼容。

## 修复结果

- 本地 CommonJS directory require 保留解析经过的 package.json，包括 main 为 JSON 或位于父目录；按 Node 包类型及 CJS wrapper 语义分析，支持非严格参数、await 变量、顶层 return/new.target 和 BOM 元数据，ESM 保持严格解析。
- Gateway 保留公开 Host，重新生成可信 X-Forwarded-*；managed Runtime 仅信任 loopback，嵌入宿主保持其 trustProxy。伪造来源头不能覆盖真实客户端来源。
- Node 原生可选/正则/同段多参数不再被窄路径解析器拒绝；Host 字符串/正则与版本条件进入 catalog、Manifest、身份和启动一致性检查。支持 Fastify addHttpMethod 的原生 Node 方法，CONNECT 隧道除外。Core 对复杂 pattern 的跨 Go/Node 重叠采用保守检查，不能证明无 Go shadow 则拒绝。
- 编码路径的 method miss 查找与首次路由一致；strict Runtime 同样拒绝后置 URL/method/条件改写。原生 HEAD 与复杂 pattern、版本条件及嵌入根 alias 保持区分；等价 pattern 忽略参数名，但保留正则、可选标记、分隔符和字面括号；正文处理在原生 generated HEAD hook 之后执行。
- 连接池每目标空闲512、总1024、30秒回收；Bridge 已结束执行的信用先释放再发布终结响应，但待发布请求和writer字节预算继续有界，取消不提前释放仍运行的handler。

## 真实接入证据

`packages/cli/test/command/native.test.ts` 从 CLI build/start 走真实 Gateway，验证 optional/regex/multi-param、Host字串/正则、同URL两版本、TRACE/QUERY/PROPFIND、真实来源IP及转发头防伪。使用未修改的 @fastify/cors，以本地注册模块传 async origin 回调，并在同模块使用不依赖Fastify的 acorn。更改插件后构建新代次，再rollback恢复旧版本响应。

原有Cookie/JWT/CORS/Helmet/Formbody/Multipart/Swagger/UI/Autoload/Static和WebSocket/SSE回归继续通过。外部数据库、Redis、SMTP未实测；Linux/macOS和原ECS双机环境未在本轮实际执行。

## 验证命令与结果

| 命令 | 观察结果 |
| --- | --- |
| `pnpm test` | 最终完整workspace通过：767通过、1条件网络跳过；Core 156、Node 99、CLI 150 |
| `pnpm exec vitest run packages/core/test packages/node/test` | 最终参数名与字面括号修复后255通过（Core 156、Node 99） |
| `pnpm exec vitest run packages/cli/test/command/native.test.ts packages/go/test/gateway/proxy.test.ts` | 2通过；最终完整workspace亦覆盖这两项真实Gateway测试 |
| `pnpm exec vitest run packages/go/test/poc/bridge/production.test.ts` | IPC修复后11通过，内含实际Go模板测试及取消/容量边界 |
| `pnpm check:structure` / `pnpm build` / `pnpm typecheck` | 全部通过 |
| `pnpm verify:packages` | 10个包清单和打包文件通过 |
| `pnpm verify:install` | 最终产物在仓库外真实安装，三语言、Bridge、资源更新和rollback通过 |
| `node scripts/gateway/benchmark.mjs --smoke` | 最终源码烟测通过，2/512两组响应无错误 |

最终完整轮在参数名及字面括号修复后执行，源码保持稳定；Core/Node另有255项定向复测。独立审查发现的问题均有先失败后通过的回归。性能矩阵及原始数据见[连接池结果](2026-12-13-gateway-pool-results.md)，本机64/256并发QPS约+39%/+31%，P99约-28%/-70%，不外推ECS容量。

验证过程中，一次与仓库外安装验证同时进行的完整运行，在主动终止Gateway并恢复后的rollback控制请求遇到 `fetch failed`（该轮CLI 149通过、1失败、1跳过）。同一用例单独复测通过，随后不并行执行其他验证的完整workspace重跑通过。本轮未稳定复现其根因，验收保留这一间歇性故障记录。

## 保留边界

CLI options仍为JSON。函数、正则和连接在应用原生注册模块内创建并按onClose释放；重复初始化和外部一次性副作用不能自动消除。计算出的本地import/require与任意fs路径需显式资源管理；node_modules由应用安装提供，rollback不恢复其内容。自定义constraint strategy、stateful Host正则和后置路由改写尚无冻结合同，继续明确拒绝。npm包本身的Node/Fastify版本、二进制及外部服务要求继续适用。

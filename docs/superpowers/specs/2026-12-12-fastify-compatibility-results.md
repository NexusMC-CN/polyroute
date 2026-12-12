# Fastify 原生扩展兼容性验收记录

**日期：** 2026-12-12。**环境：** Windows、Node 24.13.0、Go 1.26.3、Fastify 5.12.8；真实 Gateway 公网端口，真实 Node 模块加载。范围是下表版本及实际断言，不代表所有 npm 包或其他版本已经验证。

## 版本与前提

这些包的 Fastify 兼容要求来自已安装包的 fastify-plugin metadata 及其 README，而非假设它们都有 npm peerDependencies。测试包使用精确版本，lockfile 固定依赖解析。

| 包 | 版本 | 已验证行为 |
| --- | --- | --- |
| @fastify/cookie | 11.1.5 | 原生 scope、Cookie 读取、两个 Set-Cookie |
| @fastify/jwt | 10.2.9 | 注册顺序、有效/缺失/无效/过期 token、decorator 隔离 |
| @fastify/cors | 11.4.3 | 原生 OPTIONS *、预检、实际响应头、凭证选项 |
| @fastify/helmet | 13.2.1 | Node 安全响应头、不对 Go handler 误报生效 |
| @fastify/formbody | 8.0.2 | urlencoded body 经 Gateway 传递与解析 |
| @fastify/multipart | 9.4.0 | 文件内容/字段/名称、文件上限、缺少 boundary 的插件原始错误、上传取消 |
| @fastify/swagger | 9.10.0 | 原生 schema 收集顺序、文档 JSON 内容 |
| @fastify/swagger-ui | 5.2.6 | 依赖 swagger，自动注册 UI、JSON 和 CSS routes |
| @fastify/autoload | 6.3.1 | include 快照、_id 参数目录、CJS 模块、prefix |
| @fastify/static | 8.3.0 | wildcard、MIME、GET/HEAD、缺失文件、include 资源 |

普通 Node 能力使用 node:crypto 计算字节级 raw-body 摘要，使用真实 node:net 本地 TCP client/server 证明模块内连接对象、回调与关闭生命周期。没有执行外部数据库、Redis、SMTP 等服务验收，不将本地连接测试外推为这些驱动的支持证明。

## 自动发现与发布

源码/显式 routes 在写 staging 前校验；用户插件仅在私有子进程初始化。发现后的目录由 Core 验证和冻结，包含原生 HEAD、prefix root aliases 以及经验证的 OPTIONS *。输入与快照在发现结束后复核，最终 Manifest 及 Node artifact identity 包含目录；最终进程重新绑定正式代次的资源路径。

普通 start 和 rollback 不重新发现或改写旧目录。环境导致路由改变、实际跨 Go/Node shadow、插件修改快照或输入漂移均拒绝候选，保留 active。Node-only 插件/资源更新继续复用 Gateway PID 与 artifact。

不支持的 constraints、可选参数、regex、自定义 methods 和后置 onRoute URL/method 改写会明确失败；不会通过抹除条件或改写 pattern 来通过检查。OPTIONS * 仍由 Fastify 原生匹配，Go 更具体路由保持归属；另一个无全局 CORS 的 fixture 验证显式 Node OPTIONS 优先、Go/Node 自动 204 Allow 及缺失路径 404。

## 实际测试与审查

- packages/cli/test/command/compatibility.test.ts：六个真实公网组合测试，另含上传到达确认后取消、ready 失败清理和正常关闭；候选失败后旧连接继续可用。
- packages/cli/test/command/discovery.test.ts：自动目录冻结、懒读取资源路径、环境漂移、资源更新/rollback、Go shadow 冲突、插件快照改写。
- packages/core/test/route/catalog.test.ts、packages/node/test/route/catalog.test.ts：稳定 ID、重复拒绝、HEAD、root aliases、OPTIONS *、constraints 和后置 hook 改写拒绝。
- scripts/packages/install.mjs：仓库外十包真实安装、TS/ReScript/本地插件共享 Go bridge、无需手写 routes 的 Static 插件、Node-only 资源更新和 rollback。
- 独立审查发现 JSON 校验后的序列化钩子绕过，以及先采集后被用户 onRoute 改写的缺口；均先加入失败回归再修复。定向复审确认路由问题已解决，修复范围内没有新阻塞项。

性能优化、WebSocket、外部连接服务以及 Linux/macOS 实际运行不属于本记录的通过结论；远端 CI 没有在本轮重新查询。

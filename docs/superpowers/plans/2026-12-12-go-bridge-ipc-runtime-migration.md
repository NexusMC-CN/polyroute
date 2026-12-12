# Go Bridge 阶段 C：运行时切换实现计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 或 executing-plans 按任务推进；先规格审查，再质量审查。每个行为先写失败测试，再实现和验证。

**状态：** 阶段 C 实现和 Windows 验收已完成；Linux/macOS UDS 实际运行及 Go race 仍是平台门槛。结果见[阶段 C 验收记录](../specs/2026-12-12-go-bridge-ipc-runtime-c-results.md)。

**目标：** 将已验证的 v2 IPC 模块接入生成器、启动、实例恢复和公开 JSON/bytes facade，完整替换业务 HTTP Bridge，并给已有预览应用明确的迁移诊断。

**架构：** shared 保持独立的构建与运行时契约；go 生成编译期 operation registry；CLI 通过私有父子进程通道传递实例连接；Node 在握手成功后安装 facade 和报告就绪。Gateway 继续选择公开路由，控制监听器继续 loopback-only。

**技术栈：** 现有十包、TypeScript、Fastify、Go、ReScript、Vitest。Windows 候选 go-winio 固定 v0.6.4，要求 Go 1.26.0；不能自动升级应用模块以满足依赖。

## 工作区与前置证据

- [x] 核对实际 HEAD、status、worktree，沿用隔离工作区或在 `E:/CodexTrees/<name>/polyroute` 新建并关联聊天。原目录 `control.go` 的用户修改不属于本计划。
- [x] 读取 [生产规格](../specs/2026-12-12-go-bridge-ipc-production.md)、[阶段 B 实现计划](2026-12-12-go-bridge-ipc-production.md)及阶段 B 验证记录。先重跑 `pnpm build` 和 Bridge 测试，不能把历史性能结果当作当前版本保证。
- [x] 保持 generation 不可变、Go 包完整映射、internal 可见性、build constraints、embed 及 ReScript PoC 验收；扫描和验证必须先于写入。

## 任务 1：配置、编译 registry 与依赖预检

**修改：** `packages/go/src/gateway/bridge.ts`、`generate.ts`、`middleware.ts`、`module.ts`、`packages/cli/src/config/index.ts`、`packages/go/templates/gateway/registry.go`；新建 `packages/go/templates/gateway/ipc_registry.go`、`packages/go/test/bridge/registry.test.ts`。

- [x] 先为配置解析写表驱动失败测试：重复 operation、非法名字、模式、导出名、未知字段和旧 `routes` 均明确失败。生成配置采用以下显式映射，不从 HTTP method/path 推导业务名：

```ts
gateway: {
  bridge: {
    operations: [
      { operation: 'pricing.quote', mode: 'json', package: 'example.com/app/internal/pricing', function: 'QuoteJSON' },
      { operation: 'pricing.protobuf', mode: 'bytes', package: 'example.com/app/internal/pricing', function: 'QuoteBytes' },
    ],
  },
}
```

- [x] 运行 `pnpm exec vitest run packages/go/test/bridge/registry.test.ts` 确认预期失败。
- [x] 在现有 Go 构建闭包检查基础上解析完整 operation 包，先验证 internal、资源、工具链、workspace/vendor 模式，再写 staging。生成 `map[string]ipcOperation`，直接引用导出函数；签名必须为 `func(context.Context, []byte) ([]byte, error)`。
- [x] Windows 预检读取有效 `go.mod`/`go.work`、Go 工具链和解析后的依赖图。缺少或不兼容 go-winio/sys 时阻止发布，给出应用目录、所需版本和用户执行的安装命令；不运行安装命令，不改模块文件。新建应用模板可显式固定依赖和 go directive。
- [x] 把 operation 注册项、包构建闭包和实际 IPC 模板加入 Gateway artifact fingerprint；改变 Go operation 或其依赖会改变 artifact，Node-only 变动不会。
- [x] 测试 readonly、workspace、vendor、缺依赖、低 go directive、internal 越界和编译错误；逐个对四份模块元数据做前后 hash，失败时 active generation 不变。
- [x] 重跑 registry 测试及现有 Go 包/生成器测试，完成规格和质量审查后提交。

## 任务 2：Gateway startup v2 和私有实例生命周期

**修改：** `packages/shared/src/startup/index.ts`、`packages/go/templates/gateway/main.go`、`activation.go`、`bridge.go`、`packages/cli/src/runtime/supervisor.ts`；测试放入 `packages/shared/test/bridge/startup.test.ts`、`packages/go/test/bridge/startup.test.ts`。

- [x] 先写失败测试：startup 不包含 token；v2 只接受本机 endpoint；token 与 control/node token 不同；无 operation 时不启动业务 listener；同 artifact 的每次进程启动都有新 endpoint/token/session。
- [x] 运行这两份测试确认失败，再把 `ipc_registry.go` 和 B 的五份 IPC 模板（含 `ipc_json.go` 的响应域校验）接入生成器及启动。只在 bridge 配置启用时创建随机秘密与私有 listener；进程退出关闭 listener 并清理自己拥有的目录。
- [x] CLI 通过环境向 Gateway 传 bridge token，Gateway 读取后移除；startup 只输出公开的实例连接描述和固定容量。CLI 注入已持有的 token 后严格解析 v2；禁止产物、stdout/stderr 和诊断带入秘密。
- [x] 显式分开 v1/v2 parser；切换生产启动后，旧 startup 产生版本迁移错误，不能回落到 TCP/HTTP。控制 reload/activate、公开 HTTP 代理和路由协议保持各自职责。
- [x] Windows Named Pipe 的 ACL/排他性、未认证连接、半帧/慢 writer 与生命周期已实测；Linux/macOS UDS 权限和清理未在对应系统运行，保留平台门槛。

## 任务 3：异步 facade、Fastify 启动与 ReScript binding

**修改：** `packages/node/src/bridge/runtime.ts`、`client.ts`、`runtime/create.ts`、`index.ts`、`packages/cli/src/runtime/node.ts`、`packages/rescript/bindings/PolyRouteGo.res` 及用户文档；新增 `packages/node/test/bridge/facade.test.ts`。

- [x] 先写真实 Fastify 插件失败测试：插件注册/onReady 中可调用 `app.polyrouteGo.callJson` 和 `callBytes`；握手失败不得报告 Node ready；app.close 关闭所有调用且不留 listener。
- [x] 运行 facade 测试确认失败，再将安装改为异步。握手成功后装饰稳定 facade，随后注册使用它的插件和路由，全部 ready 后才发送 Node startup。发现和严格路由模式均验证此顺序。
- [x] facade 只转发到当前已认证客户端，公开 `callJson`/`callBytes`/`close` 及错误类型；不导出队列内部状态，不提供自动重放或 pool。Bridge 未配置时维持明确的未配置语义。
- [x] ReScript binding 使用应用侧 JSON 与 `Uint8Array`；在真实 ReScript 编译应用中调用 JSON 和 npm/Go Protobuf，覆盖 int64 字符串、bytes、嵌套/重复字段及畸形输入；重跑重复 route.res、相对资源与源诊断验收。
- [x] `request({method,path,json})` 不自动转成 operation。TS 给出编译错误，JS 如保留迁移 stub，仅抛明确的 API 迁移错误；不得执行 HTTP 或动态注册 fallback。
- [x] 运行 Node Bridge、Fastify 插件、ReScript 互操作及类型检查；审查并提交。

## 任务 4：CLI rebind ACK、恢复和 rollback

**修改：** `packages/cli/src/runtime/supervisor.ts`、`node.ts`、`application.ts`、`packages/node/src/bridge/runtime.ts`、`packages/cli/src/generation/rollback.ts`；新增 `packages/cli/test/bridge/rebind.test.ts`。

- [x] 为先认证后替换、错误 session/artifact、并发替换、陈旧 ACK 与无 ACK 超时写真实连接回归；陈旧/丢失 ACK 由 Supervisor 专项测试验证。
- [x] 先验证替换行为缺失，再将 `updateRuntimeBridge` 改为 Promise：校验同一 artifact，认证后原子替换并关闭旧连接；失败保留旧连接。
- [x] Node 串行处理 rebind，在 await 成功后返回携带原 requestId 的 ACK；CLI 只在匹配 ACK 后更新所属 Gateway 引用。超时/断线走既有 supervisor recovery，不在低层 IPC 客户端重连。
- [x] 新旧 Node session 可同时连接旧 Gateway。Node-only 发布不重建或重启 Gateway；新 Node 验证 catalog 和握手后才激活，旧 Node 至健康检查成功前仍可恢复。
- [x] Go 更新允许短暂公网端口中断；在 candidate 私有 listener、Node 和 Manifest 均验证成功之前，不删除旧 executable/Node/generation。激活失败恢复旧实例；同 artifact 进程崩溃也必须重新握手新 endpoint/token。
- [x] rollback 必须指向目标 generation 对应的正确 Gateway 实例，禁止只换 Manifest 而让 facade 残留到别的实例。测试指针发布失败、启动失败、ACK 丢失和 rollback 后的业务调用；审查并提交。

## 任务 5：迁移说明与黑盒发布门槛

**修改/新增：** `docs/guides` 中现有 Bridge 指南、示例配置及 `packages/cli/test/bridge/migration.test.ts`、`lifecycle.test.ts`。

- [x] 先给旧配置写失败黑盒测试。`gateway.bridge.routes`、旧 HTTP body 限制和旧超时配置必须给准确的配置路径与迁移说明；JSON/bytes payload 固定 1 MiB，默认超时 5 秒、单调用最多 30 秒。不可静默忽略旧值。
- [x] 文档同时给旧 method/path request 和新 operation 两种完整例子；Go `net/http` 公开 handler 保留，业务 Bridge 另写 context/bytes adapter。说明取消是协作式、错误分类、容量和没有 exactly-once。
- [x] 真实 CLI 黑盒覆盖 plugin boot、Node-only 更新、Go 更新与失败、同 artifact 崩溃恢复、rollback 和打包安装；PID、artifact、generation 与业务结果在测试中逐项核对。

| 场景 | 必须观测的结果 |
| --- | --- |
| 首次启动 | Bridge 握手 → Fastify 插件成功 → Node ready → Gateway activate |
| Node-only 更新 | Gateway PID/artifact/endpoint 不变；新旧 Node session 同时可用；旧实例保留到健康检查成功 |
| Node-only 失败 | 活动 generation 和原服务不变，candidate 完整清理 |
| Go 更新成功 | 新 Gateway/endpoint/token/session；公网短暂中断被记录；旧调用明确完成或失败 |
| Go 编译/启动/健康检查失败 | 旧 executable、Node 和 generation 可恢复且业务成功 |
| 同 artifact 崩溃恢复 | 新进程、新实例握手及匹配 rebind ACK；不重放原调用 |
| 错误身份/ACK 超时 | 发布失败，不能把 Node 关联到未认证实例 |
| rollback | HTTP 路由与 Bridge 同时回到目标 generation/实例 |
| 打包安装 | 新建及已有应用在独立安装目录运行，依赖诊断正确，模块元数据不变 |

- [x] 运行 `pnpm test`、`pnpm typecheck`、`pnpm build`、`pnpm check:structure`、`pnpm verify:packages`、`pnpm verify:install`、`git diff --check`。有 C 编译器的平台另跑 Go race；缺环境就准确记录未运行。
- [x] 重复 B 的消息尺寸/并发/负载形状并报告 admission、排队时延、吞吐和错误；两个 250 ms 预热试跑显示首轮差异，最终用 1 秒预热复测，采样边界见结果记录。运行时验收不由性能数据替代。
- [x] 完成独立规格与质量审查、迁移和平台验证记录后，方可声明 C 完成。GraphQL/Mercurius 的 resolver/loader 真实生态验收属于阶段 D，不在此处宣称完成。未经用户授权不推送、创建 PR 或合并。

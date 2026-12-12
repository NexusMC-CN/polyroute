# Go Bridge 阶段 C、公开流与 Go 依赖验收结果

日期：2026-12-12。工作树：`E:/CodexTrees/polyroute-ipc-production-20261212/polyroute`；分支 `codex/ipc-runtime-streaming-20261212`；阶段 C 功能提交 `a8878c749b827a9788815e5dfdfa3161065e4a38`，Supervisor ACK 超时回归补充提交 `9e8371db863c052371f56b624e302d2c40418389`，基线阶段 B `0b487288b3ec576b58efdbb50f62c8bd7700a984`。

本记录适用于本机 Windows x64 的生产 Gateway、CLI、Node/ReScript facade 和 Go operation 路径；不会把未运行的平台验收写成通过。WebSocket/SSE 依用户确认仅覆盖公开路由；Bridge 保持 unary JSON/bytes。

## 已交付行为

- 生产 Bridge 从 v1 HTTP 切换到本机 IPC v2：Go 配置使用显式 `gateway.bridge.operations`；编译时生成静态 operation registry，Go 业务函数签名是 `func(context.Context, []byte) ([]byte, error)`。无 operations 时不启动 IPC listener。没有业务 HTTP fallback。
- Gateway startup v2 只描述 endpoint 和固定容量；Supervisor 经私有进程消息注入实例凭证，Go 消费后删除环境变量。连接认证绑定 artifact 与实例 session。Node 在 Fastify 插件启动前完成握手；稳定 facade 原子替换连接，先握手再 ACK，失败保留旧连接，关闭会清理在途调用。
- TypeScript 和 Fastify 插件使用 `callJson`/`callBytes`，ReScript binding 使用 JSON 与 Uint8Array。实际 Protobuf 互操作检查 int64 字符串、bytes、嵌套/重复字段、畸形输入以及后续健康请求。旧配置有带路径的迁移诊断，旧 JavaScript request stub 明确拒绝。
- 新增 `polyroute go get <module@version...>`，通过原生 Go 在配置的 `goModuleDir` 安装模块。普通 Go 路由能导入并调用第三方包。只有显式安装会更新用户模块元数据；Gateway build/dev/start 使用 readonly/vendor。新建模块包含固定 Windows 传输依赖及 tidy/vendor import anchor；现有文件不由 init 覆盖。
- Go Gateway 公开端口通过原生代理承载 Fastify WebSocket 和 SSE，也支持 Go 原生 net/http。文本/二进制 WebSocket 帧、ping/pong、SSE 增量发送、客户端取消、鉴权、私有 header 过滤、Node-only 更新期间的代次固定及旧实例有界关闭均有真实 socket 验收。流不迁移或自动重放。

用户指南：[Go Bridge 与迁移](../../bridge.md)、[Go 依赖](../../dependencies.md)、[WebSocket/SSE](../../streaming.md)。完整设计和选择：[本轮范围规格](2026-12-12-public-streams-go-dependencies-design.md)。

## 验证结果

验证平台为 Windows 10.0.26300 x64、Node v24.13.0、Go go1.26.3 windows/amd64；Go 应用指令要求 1.26.0。

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | 退出 0。 |
| `pnpm build` | 十个包构建成功，退出 0。 |
| `pnpm test` | 77 个测试文件、702 项通过、1 项默认跳过；跳过项是显式启用网络的 UUID 安装验收，后面单独运行。 |
| Go dependency network acceptance | `POLYROUTE_GO_DEPENDENCY_NETWORK=1 pnpm exec vitest run packages/cli/test/command/go.test.ts packages/cli/test/command/init.test.ts packages/cli/test/command/dependencies.test.ts --maxWorkers=1`：3 个文件、11 项通过。真实 `go get github.com/google/uuid@v1.6.0` 后，Go 路由编译并返回依赖的 UUID 结果，IPC operation 同宿主工作，构建/服务前后四类 Go 元数据保持不变。 |
| 公开流定向验收 | `pnpm exec vitest run packages/go/test/gateway/stream.test.ts packages/go/test/gateway/stream.integration.test.ts packages/node/test/runtime/stream.test.ts packages/go/test/gateway/middleware.integration.test.ts packages/go/test/gateway/limits.integration.test.ts --maxWorkers=1`：5 个文件、17 项通过。真实 Go/Fastify socket，包括 WebSocket、SSE、取消、更新和关闭。 |
| `pnpm check:structure` | 214 个代码文件通过。 |
| `pnpm verify:packages` | 十个发布包清单和文件检查通过。 |
| `pnpm verify:install` | 十个真实 tarball 在 workspace 外安装成功；TypeScript、ReScript、Go 与 Fastify 插件均运行，通过私有 Bridge 调用 Go。文件路由、原生 Go 注册、Node-only 更新和 rollback 通过。 |
| `git diff --check` | 提交前无空白错误；Git 只提示 LF/CRLF 将转换。 |

独立集成审查先发现 Go SSE `WriteHeader(200)` 会在响应尚未到达客户端时解除请求启动时限。新增真实 Go 回归复现显式及隐式 buffered SSE，以及 flush 失败；随后只在 `ResponseController.Flush` 成功后晋升 SSE。回归和公开流套件通过。第二次只读复核确认没有剩余 P1/P2；评审未执行测试或修改文件。

Supervisor 的 request/ACK 相关性也增加了真实消息边界测试：过期 requestId 的 ACK 被忽略；ACK 永不返回时，20 秒 startup 窗口到期并保留旧 Gateway 关联。新增测试先按预期失败，再抽出同一 Supervisor 操作供集成和测试使用；超时/匹配成功两种场景通过。

原仓库 `E:/BlockBridge/polyroute/packages/go/templates/gateway/control.go` 的 Git blob 仍为 `c85b3ac6025b360be61295ecd315ae576bb84eb2`；该用户修改未带入工作树。没有推送、创建 PR 或合并。

## 阶段 C 生产模块抽样

冻结源码后、没有测试/构建并行运行时执行：

~~~sh
node scripts/bridge/production.mjs --output=.codex/bridge-stage-c-production.json --duration-ms=1000 --warmup-ms=250 --trials=3 --concurrencies=16,64
~~~

[首次机器报告](../benchmarks/2026-12-12-bridge-stage-c-production.windows.json)记录 36/36 行完成，source commit 为 `a8878c749b827a9788815e5dfdfa3161065e4a38`，开始时工作树为空。此份抽样先于 ACK 超时测试补充提交；最终代码还会重新采样。36 组共 221,574 次成功、0 次错误。工作负载是 256 B 小消息、524,288 B 大消息、约 8:1 混合；两种 JSON/bytes 模式，逻辑并发 16/64，各三轮。计时包含 admission wait 和 drain，吞吐只计成功；JSON 会解析返回值，bytes 则回传相同 JSON 表示的原始字节。

| mode | workload | 并发 | 成功 req/s（三轮中位） | P99 ms（三轮中位） | 排队 P99 ms（三轮中位） |
| --- | --- | ---: | ---: | ---: | ---: |
| bytes | small | 16 | 13,380 | 2.36 | 0.07 |
| bytes | small | 64 | 14,271 | 7.93 | 0.10 |
| bytes | large | 16 | 755 | 34.70 | 12.38 |
| bytes | large | 64 | 793 | 107.60 | 88.73 |
| bytes | mixed | 16 | 5,002 | 8.10 | 0.27 |
| bytes | mixed | 64 | 5,205 | 23.90 | 0.27 |
| json | small | 16 | 14,034 | 2.50 | 0.08 |
| json | small | 64 | 16,833 | 8.25 | 0.11 |
| json | large | 16 | 212 | 87.96 | 28.23 |
| json | large | 64 | 233 | 290.39 | 230.37 |
| json | mixed | 16 | 1,642 | 22.96 | 1.92 |
| json | mixed | 64 | 1,497 | 60.15 | 7.43 |

机器负载未固定。相同机器上阶段 B 报告记录了更高的小消息吞吐；按 B 的结果文件对照，bytes/JSON 小消息的三轮中位吞吐约为 41.7k–47.9k req/s，阶段 C 为 13.4k–16.8k。C 大消息 bytes 为 755–793 req/s，JSON 为 212–233。这个短时结果提示需要单独做性能分析；由于两次来自不同源码提交、Go/Node 实现和日期，且不是受控基准，不把差值归因于某一代码路径，也不作倍数保证。阶段 C 的主目标是生产接入/正确性，容量上限仍由独立状态机测试保证。

## 平台边界

Linux/macOS UDS 真实运行、文件权限/清理和流式 socket 尚未在这些系统执行；本机 WSL 未安装。跨编译不算运行验收。Go `CGO_ENABLED=0`，机器没有 gcc/clang，因此没有运行 Go race detector。普通 Windows 测试不能替代这些平台门槛。性能计数是单机短时采样，不是长期稳定性或生产负载承诺。

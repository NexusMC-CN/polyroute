# Go Bridge 阶段 C、公开流与 Go 依赖验收结果

日期：2026-12-12。工作树：`E:/CodexTrees/polyroute-ipc-production-20261212/polyroute`；分支 `codex/ipc-runtime-streaming-20261212`；阶段 C 功能提交 `a8878c749b827a9788815e5dfdfa3161065e4a38`，Supervisor ACK 超时回归提交 `9e8371db863c052371f56b624e302d2c40418389`，最终抽样前的文档快照提交 `9e42dce519af9af2dcf8452bf45876605e76bad5`，基线阶段 B `0b487288b3ec576b58efdbb50f62c8bd7700a984`。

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

独立集成审查先发现 Go SSE `WriteHeader(200)` 会在响应尚未到达客户端时解除请求启动时限。新增真实 Go 回归复现显式及隐式 buffered SSE，以及 flush 失败；随后只在 `ResponseController.Flush` 成功后晋升 SSE。回归和公开流套件通过。第二次只读复核确认没有剩余 P1/P2；评审未执行测试或修改文件。 Supervisor rebind 新增匹配 requestId ACK 与 ACK 丢失超时回归；陈旧 ACK 被忽略，20 秒未收到 ACK 时旧 Gateway 关联保留。新测试先按预期失败，修复后通过。

Supervisor 的 request/ACK 相关性也增加了真实消息边界测试：过期 requestId 的 ACK 被忽略；ACK 永不返回时，20 秒 startup 窗口到期并保留旧 Gateway 关联。新增测试先按预期失败，再抽出同一 Supervisor 操作供集成和测试使用；超时/匹配成功两种场景通过。

原仓库 `E:/BlockBridge/polyroute/packages/go/templates/gateway/control.go` 的 Git blob 仍为 `c85b3ac6025b360be61295ecd315ae576bb84eb2`；该用户修改未带入工作树。没有推送、创建 PR 或合并。

## 阶段 C 生产模块抽样

冻结源码后、没有测试/构建并行运行时执行：

~~~sh
node scripts/bridge/production.mjs --output=.codex/bridge-stage-c-production.json --duration-ms=1000 --warmup-ms=1000 --trials=3 --concurrencies=16,64
~~~

最终机器报告位于[阶段 C benchmark JSON](../benchmarks/2026-12-12-bridge-stage-c-production.windows.json)，source commit 是 `9e42dce519af9af2dcf8452bf45876605e76bad5`，36/36 组完成，开始时工作树为空。共 636,443 次成功、0 次错误。负载为 256 B 小消息、524,288 B 大消息、约 8:1 混合；JSON/bytes 两种模式，并发 16/64，各三轮。吞吐包含 admission wait 和 drain，只计成功。JSON 会解析返回值，bytes 回传相同 JSON 表示的字节。

| mode | workload | 并发 | 成功 req/s（三轮中位） | P99 ms（三轮中位） | 排队 P99 ms（三轮中位） |
| --- | --- | ---: | ---: | ---: | ---: |
| bytes | small | 16 | 50,563 | 0.83 | 0.03 |
| bytes | small | 64 | 48,344 | 3.43 | 0.03 |
| bytes | large | 16 | 1,145 | 25.83 | 5.78 |
| bytes | large | 64 | 1,175 | 67.97 | 57.82 |
| bytes | mixed | 16 | 7,761 | 10.24 | 0.17 |
| bytes | mixed | 64 | 8,259 | 17.84 | 0.12 |
| json | small | 16 | 42,311 | 1.01 | 0.04 |
| json | small | 64 | 47,877 | 3.70 | 0.05 |
| json | large | 16 | 240 | 73.53 | 18.28 |
| json | large | 64 | 238 | 280.73 | 223.89 |
| json | mixed | 16 | 1,967 | 18.71 | 1.40 |
| json | mixed | 64 | 2,036 | 41.58 | 4.04 |

两个 250 ms 预热试跑的小消息首轮明显偏低，试次在约 10k 与 45k+ req/s 之间；最终报告把预热提高到 1 秒，三轮结果收敛到表中范围。机器负载未锁定，阶段 B/C 使用不同源码提交且预热不同，短时样本不构成受控 A/B 测试；这里不声称性能提升或回归，也不作长期性能保证。容量上限由独立状态机测试保证。

## 平台边界

Linux/macOS UDS 真实运行、文件权限/清理和流式 socket 尚未在这些系统执行；本机 WSL 未安装。跨编译不算运行验收。Go `CGO_ENABLED=0`，机器没有 gcc/clang，因此没有运行 Go race detector。普通 Windows 测试不能替代这些平台门槛。性能计数是单机短时采样，不是长期稳定性或生产负载承诺。

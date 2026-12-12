# Go Bridge 阶段 B：实现与验证结果

日期：2026-12-12（Asia/Shanghai）。基线 `1ec3fa5`，工作树 `E:/CodexTrees/polyroute-ipc-production-20261212/polyroute`，分支 `codex/ipc-production-20261212`。

## 结论与边界

[阶段 B 计划](../plans/2026-12-12-go-bridge-ipc-production.md)的五项任务已完成：shared v2 契约、Node 有界客户端、Go 私有传输与编译 operation 分发器、跨语言回归、性能抽样和[阶段 C 切换计划](../plans/2026-12-12-go-bridge-ipc-runtime-migration.md)。生产源不依赖旧 PoC fixture，没有新增 workspace 包。

**正式运行时仍使用原 HTTP Bridge。** 本阶段没有将 v2 接入生成器、Gateway main、CLI startup/rebind、Fastify facade 或 ReScript 正式 binding。`app.polyrouteGo.callJson/callBytes` 的公开接入和旧 request API 迁移属于 C；GraphQL/Mercurius 属于 D。十包清单、公开路由协议和 v1 parser 保持原状。

## 交付

| 模块 | 实际行为 |
| --- | --- |
| shared `bridge/ipc/frame.ts`、`connection.ts` | 24 字节 v2 帧；固定向量、分片/合帧、长度先验、坏帧/截断拒绝；严格本机连接与固定容量解析 |
| Node `bridge/ipc/queue.ts`、`json.ts` | 256 个等待项、64 个 wire 请求、8 MiB 调用信用与独立 writer 信用；FIFO；安全 bytes 快照；有界 plain JSON |
| Node `bridge/ipc/client.ts`、`connection.ts` | 先握手后调用；nonce/artifact/session 校验；默认 5 秒/最大 30 秒；首字节后固定 2 秒帧预算、2 秒 writer/握手预算；空闲不过期；明确关闭与断线错误 |
| Go 五份 `ipc_*.go` 模板 | 私有 Named Pipe/UDS、单 writer、静态 operation registry、输入/输出 JSON 域检查、panic/业务错误隔离、取消和执行槽 |
| 独立应用宿主 | 显式固定依赖；readonly 编译；模块元数据 hash；真实 Node/Go 互操作、状态和平台验证 |

sent 调用取消或本地写完均不归还 wire/payload 信用；终结响应或断线才归还。Go 执行/请求槽在 handler 真正退出后归还，取消或关闭连接不能给忽略 context 的业务腾出执行容量。8 MiB 是各项协议预算，不是整个进程、业务 handler 或调用方对象的内存上限。

Go JSON 采用有界 token 遍历，使安全整数、深度 128、节点 100000 等域约束与 Node 一致。非法业务输出返回该调用的 `business/RESULT`，不会连带断开其他调用。Node 对收到的值只做域检查，不重新编码并错误施加另一个 payload 限制；真实宿主验证了 wire 内合法的 99999 个安全 `1e15` 值。

## 测试和审查证据

实现前运行了新增测试并观察到缺少模块/模板的预期失败。修复过程还实际重现了：连接默认值被原对象修改、额外 `__proto__` 被接受、可变 options 导致监听器残留、options getter 同步 abort、JSON 描述符过量遍历，以及非法业务 JSON 使整条连接失败；补测后修复并重跑。

真实本地流和独立 Go 宿主覆盖：64 个乱序响应、256 等待队列、排队超时、queued/sent 取消差异、写回调早于/晚于终结响应、实际大消息信用、半帧 trickle、空闲存活、写停滞、重复 ID/响应、未发送 ID、模式/metadata/错误种类损坏、panic、超大或非法响应、8 个未认证连接、断线全部 Promise 结束、旧实例与新实例分离、大小消息混合和三轮取消风暴后恢复。

另做两项有意退化检验，随后恢复源码并确认通过：

- Node sent-cancel 提前 `queue.complete`：取消/等待队列测试退出 1；恢复后退出 0。
- Go 执行上限从 64 改为 65：第二连接应 overload 的测试收到成功而失败；恢复 64 后通过。

独立规格审查、质量审查和定向复审已完成。真实发现均已处理；关于无 `m` 的 JavaScript `$` 接受末尾换行的静态意见，经实际 Node 执行和回归测试证实不成立。最后一次 JSON 隔离修复复审未发现剩余缺陷或新增回归。审查本身只读，执行验证由主工作区完成。

| 命令/检查 | 观察结果 |
| --- | --- |
| `pnpm test` | 67 个 Vitest 文件、648 项测试通过；其中 Go 132、Node 81、shared 87 |
| B 宿主与抽样驱动定向复测 | 2 个文件、12 项通过；测试宿主直接读取 shared 源契约，避免依赖陈旧 dist |
| `pnpm typecheck` | 退出 0 |
| `pnpm build` | 十个包构建通过 |
| `pnpm check:structure` | 200 个代码文件检查通过 |
| `pnpm verify:packages` | 十包真实打包清单通过；Go 包包含新模板 |
| `pnpm verify:install` | 最后一次独立运行通过：真实安装、三语言公开路由、原 Bridge、原生注册、Node-only 更新和 rollback |
| `git diff --check` | 通过 |

验证期间保留了两类非绿色观察，没有用最终通过覆盖历史：

1. 增加 Go 编译宿主后，默认文件并行出现旧注册测试 60 秒超时及清理 hook 超时。Go 包测试改为最多 4 workers，宿主清理先等子进程退出，自有 afterAll 使用 30 秒预算；后续完整测试通过。没有放宽生产协议时限。
2. 一次安装复验出现原 Fastify `bound _after` 插件启动超时；相同生产源码单独重跑通过，原因未证实。原 v1 启动、facade、Gateway main/control 与基线没有差异，未为消除偶发失败修改它们。

## 平台、依赖和只读构建

- 实际平台：Windows `10.0.26300` x64；Node `v24.13.0`；Go `go1.26.3 windows/amd64`。独立应用的 go directive 是 `1.26.0`，固定 `go-winio v0.6.4` 和 `x/sys v0.49.0`。
- 宿主在临时目录用 `-mod=readonly` 构建/测试，前后比较 `go.mod`、`go.sum`、`go.work`、`go.work.sum` 的元数据 hash；构建没有重写它们。B 的宿主使用 `GOWORK=off`，不扩大 A 的 workspace/vendor 兼容性结论。
- Windows 实测了保护 DACL、唯一当前用户允许 ACE、排他占名失败、远程 pipe 路径拒绝，以及真实 byte-mode 通信。固定依赖的 `pipe.go` 亦核对了 `FILE_PIPE_REJECT_REMOTE_CLIENTS` 和首实例 `FILE_CREATE`；没有跨机器连接实测。
- Linux/macOS 权限与清理测试成功交叉编译；未在 Unix 运行，不能把编译写成 0700/0600 或清理验收通过。
- 本机 `CGO_ENABLED=0`，没有找到 gcc/clang；Go race detector **未运行**。
- 原目录用户 `packages/go/templates/gateway/control.go` 未修改，前后 Git blob hash 均为 `c85b3ac6025b360be61295ecd315ae576bb84eb2`。

## 冻结源码的性能抽样

[原始报告](../benchmarks/2026-12-12-bridge-production.windows.json)：`isComplete=true`，36 行，源提交 `04fa5dc0077ef0d7281921ae05a181f982614385`，开始时 `sourceStatus` 为空。2026-12-12 21:47:13–21:48:10（Asia/Shanghai）运行；驱动先编译并测试独立宿主，随后开始抽样。抽样计时期间没有并行运行构建、测试或安装检查。

```powershell
pnpm build
node scripts/bridge/production.mjs --output=docs/superpowers/benchmarks/2026-12-12-bridge-production.windows.json --duration-ms=1000 --warmup-ms=250 --trials=3 --concurrencies=16,64
```

两种模式 × 小/大/混合三类 × 逻辑并发 16/64 × 三轮。小消息 256 B，大消息 524288 B，混合约 8 小 : 1 大。JSON 返回解析后的值；bytes 回传相同 JSON 表示的字节，省去解析，因此不能当作纯传输差。每组新 Go 进程，Node 驱动复用，随机运行顺序保存在原始报告。

两种模式共用 benchmark-only FIFO admission，按 payloadBytes + 4120 计费，最多 64 调用和 7 MiB。7 MiB 为 JSON 的保守入队预算留余量；大消息实际最多 admission 13，不是逻辑调用方全部在途。admission 不是 SDK 的新上限，也不是 Go 内部计数；运行时内部峰值没有暴露，不能把未测指标当作零。排队时间计入用户时延，吞吐分母包含 drain；预热完全结束后再计量。

**604995 次测量调用全部成功，错误 0，测量错误率 0%。** 下表为三轮中位数，时延单位 ms；原始报告保留每轮和分尺寸结果。

| mode | workload | 逻辑并发 | 成功 req/s | P99 | 排队 P99 |
| --- | --- | ---: | ---: | ---: | ---: |
| bytes | small | 16 | 47207 | 0.88 | 0.03 |
| bytes | small | 64 | 47919 | 2.49 | 0.03 |
| bytes | large | 16 | 1136 | 24.77 | 7.92 |
| bytes | large | 64 | 1166 | 92.59 | 76.90 |
| bytes | mixed | 16 | 7821 | 5.02 | 0.19 |
| bytes | mixed | 64 | 7672 | 19.65 | 0.14 |
| json | small | 16 | 41732 | 1.04 | 0.05 |
| json | small | 64 | 44876 | 4.16 | 0.04 |
| json | large | 16 | 229 | 81.96 | 21.77 |
| json | large | 64 | 237 | 283.90 | 230.21 |
| json | mixed | 16 | 1783 | 21.07 | 1.68 |
| json | mixed | 64 | 1818 | 46.28 | 5.09 |

混合大消息仍提高小消息尾延迟：逻辑并发 64 时，小消息单独/混合的 P99 中位数分别为 bytes 2.49/19.59、JSON 4.16/43.98。admission 实际峰值最多 64 调用、6869304 B，均在驱动预算内；框架容量正确性来自独立回归与退化测试，不能由这些性能数字替代。

机器为 Intel Core Ultra 5 125H、18 逻辑 CPU、33846259712 B 物理内存。开发机未锁频，也没有控制全部背景负载；本次仅 250 ms 预热、1 秒抽样，未测 CPU/分配/RSS，不给性能倍数或长期稳定性承诺。A 使用不同源版本、时长和 admission，不能据此直接比较倍率。

## 阶段 C 输入与保留门槛

下一步按 [C 计划](../plans/2026-12-12-go-bridge-ipc-runtime-migration.md)依次完成 operation 配置/生成 registry 和依赖预检、startup v2、异步 Fastify facade/ReScript binding、CLI 握手后 rebind ACK、Node-only/Go 更新/恢复/rollback 黑盒验收及旧 request 配置迁移。Unix 实跑、可用环境下的 race、真实应用依赖准入仍须分别给出证据。B 独立宿主通过不代替运行时发布验收。

变更与验证记录保留在本地分支；未推送、创建 PR 或合并。

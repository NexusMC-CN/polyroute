# Go Bridge 本地 IPC：阶段 A 结果

日期：2026-12-12（Asia/Shanghai）。工作树：`E:/CodexTrees/polyroute-bridge-ipc-design-20261212/polyroute`，分支 `codex/bridge-ipc-design-20261212`，基于 `1ad5fa6`。

## 结论与交付边界

建议继续按本地 IPC 方向实现生产 Bridge。独立原型已证明：Windows Named Pipe 上，一个持久连接能够承载并发、乱序的 JSON/bytes 调用；真实应用 Protobuf 和编译后的 ReScript 共用该客户端；容量、取消、坏帧、关闭及身份校验有可执行证据。正常回声 144 组、同业务报价 24 组和混合负载 18 组均零错误；过载另外报告，不能混入成功吞吐。

本阶段没有迁移生产 Gateway、CLI、Node/Fastify facade，也没有移除现有生产 HTTP Bridge。新增代码只在 `fixtures/bridge-ipc`、PoC 测试和测量脚本；十个 workspace 包名及生产源保持原状。当前原型为 Node 发起、Go 响应的 unary 调用，不包含 Go 主动反向调用、流或订阅。GraphQL/Mercurius 真实接入留在后续生态验收，不能把 Protobuf/ReScript 通过当成 GraphQL 已通过。

主要后续风险是：混合大消息会提高小消息尾延迟；拒绝风暴会消耗 Node 调度能力；JSON 数字数组的校验/编解码可能主导成本；Windows 依赖要求应用明确满足 Go 工具链约束。阶段 B 采用[生产规格](2026-12-12-go-bridge-ipc-production.md)和[实现计划](../plans/2026-12-12-go-bridge-ipc-production.md)，不能直接把 fixture 复制进运行时。

后续进展：阶段 B 的实现、独立宿主验证和新源版本抽样见[生产模块结果](2026-12-12-go-bridge-ipc-production-results.md)。正式运行时切换仍属于阶段 C，本文件的 A 阶段历史测量没有改写。

## 原始数据与可复现性

| 报告 | 源提交 | 内容 |
| --- | --- | --- |
| [echo.windows.json](../benchmarks/2026-12-12-bridge-echo.windows.json) | `2fba107a3e04bd5f42f9c17055ee7b35bc62d678` | 144 行；3 模式 × 4 payload × 4 逻辑并发 × 3 轮 |
| [quote.windows.json](../benchmarks/2026-12-12-bridge-quote.windows.json) | `b606c72df0ae40101c125a1c7ee076536f6f6764` | 24 行；2 表示 × 2 附件尺寸 × 2 并发 × 3 轮，另有 codec-only 数据 |
| [load.windows.json](../benchmarks/2026-12-12-bridge-load.windows.json) | `b606c72` | 18 行混合/对照负载，另有 6 个故障场景 |
| [stress.windows.json](../benchmarks/2026-12-12-bridge-stress.windows.json) | `b606c72` | 12 行原始过载，主动绕过调用方 admission |

四份报告均 `isComplete=true`，开始时 sourceStatus 为空。源提交不同的数据没有混成同一轮：`b606c72` 修复自定义 TypedArray 输入及非法错误类型，并增加补测；回声表是前一冻结提交的历史测量，不宣称最终版本逐点性能完全相同。原始文件包含每轮顺序、成功/错误、P50/P95/P99、CPU、RSS、分配和实际队列计数。早期中断/诊断数据不参与这些结果。

```powershell
pnpm build
node scripts/bridge/benchmark.mjs --output=.codex/bridge-matrix-fixed.json
node scripts/bridge/quote.mjs --output=.codex/bridge-quote.json
node scripts/bridge/load.mjs --output=.codex/bridge-load.json
node scripts/bridge/benchmark.mjs --stress --cases=ipc-json --sizes=256,524288 --concurrencies=64,256 --trials=3 --warmup-ms=1000 --duration-ms=3000 --output=.codex/bridge-stress.json
```

首份回声报告须检出其记录的源提交并构建后复现；当前脚本运行会记录当前提交，不能冒充历史提交。主回声/报价预热 3 秒、测量 10 秒；mixed/control 预热 1 秒、测量 3 秒；stress 预热 1 秒、测量 3 秒。每组 3 轮，顺序随机化并保存在各报告的 order 中。各命令依次运行，测量期间不运行测试/构建。

机器：Windows `10.0.26300`、x64、Intel Core Ultra 5 125H、18 逻辑 CPU、33846259712 字节物理内存；Node `v24.13.0`、Go `go1.26.3 windows/amd64`。这是交互式开发机，未锁定 CPU 频率、未建立专用无背景负载环境；观察到明显轮次波动，因此列中位数和范围，不给固定倍数承诺。

## 比较口径

HTTP 基线是真实 `buildGateway` 产物和生产 `createGoBridgeClient`，不是简化 HTTP echo。以 bootstrap 启动，不激活公网端口；保留原控制/身份/JSON 检查。调用包含应用 `.json()`，与 IPC 返回对象的语义一致。HTTP 使用 Node 默认 fetch 连接池，没有强制每请求建连接，也没有假定连接数与单条 IPC 相同。两端复用完全相同的 Go Echo 业务函数。

`ipc-bytes` 原样回传同一序列化 JSON 的字节，省掉 JSON 解析/校验部分成本；它没有现有生产 raw-HTTP 对应 API，不能把这列描述为纯传输速度差，也不是 Protobuf 测量。

正常回声中，三种模式共用 benchmark-only FIFO admission：`min(64,floor(8MiB/(payloadBytes+4120)))`；512 KiB 时实际最多 15 个请求进入调用层。表中的 1/16/64/256 是逻辑调用方，并不都等于 wire 在途。等待包含在用户可见时延中；该 FIFO 不是 PoC SDK 已实现的功能。报价对两种表示使用相同 admission，以较大的请求编码长度计算。

预热调用全部结束后才启动计数；测量窗口内启动的调用全部 drain，吞吐分母包含 drain 时间。失败不计作成功吞吐或成功延迟。直方图向上取整：100 ms 以下 0.01 ms，以上 1 ms，最大 20100 ms。三轮 P99 的中位数不等于把三轮样本合并后的 P99。

## 回声结果

每格为成功 req/s 中位数（最小–最大）及 P99 ms 中位数。完整 P50/P95/P99 和 admittedConcurrency 见原始文件。

| payload B | 逻辑并发 | HTTP JSON req/s / P99 | IPC JSON req/s / P99 | IPC bytes req/s / P99 |
| ---: | ---: | --- | --- | --- |
| 256 | 1 | 1119 (1096–1190) / 1.47 | 9672 (6449–9850) / 0.26 | 10198 (4617–10454) / 0.25 |
| 256 | 16 | 2316 (1290–2544) / 17.60 | 22452 (18255–44929) / 1.66 | 21576 (20264–28531) / 1.97 |
| 256 | 64 | 1333 (1289–2500) / 73.78 | 41033 (17834–43708) / 3.37 | 20186 (19390–49448) / 6.47 |
| 256 | 256 | 2474 (1263–2493) / 129 | 38569 (17777–41142) / 14.48 | 19956 (19380–42518) / 19.66 |
| 4096 | 1 | 1216 (910–1644) / 1.70 | 4628 (3798–5928) / 0.48 | 8857 (4193–8969) / 0.31 |
| 4096 | 16 | 1278 (1127–2298) / 24.83 | 12758 (11096–20571) / 4.58 | 26977 (12971–28895) / 2.56 |
| 4096 | 64 | 2250 (2105–2335) / 43.49 | 12276 (10114–20902) / 11.12 | 26995 (12330–29256) / 6.76 |
| 4096 | 256 | 1303 (1128–2168) / 228 | 10906 (10767–20451) / 36.70 | 12551 (12004–12650) / 31.45 |
| 65536 | 1 | 442 (397–608) / 5.41 | 959 (880–1431) / 2.98 | 3853 (2481–4123) / 0.92 |
| 65536 | 16 | 495 (495–1025) / 54.42 | 1982 (1821–2975) / 15.11 | 4226 (3266–5532) / 11.84 |
| 65536 | 64 | 541 (504–592) / 155 | 2924 (1759–2999) / 39.24 | 3347 (3272–5525) / 41.20 |
| 65536 | 256 | 627 (531–953) / 568 | 2764 (1836–2923) / 166 | 5470 (3169–5854) / 82.82 |
| 524288 | 1 | 96 (52–97) / 32.66 | 131 (127–171) / 12.71 | 603 (461–801) / 4.73 |
| 524288 | 16 | 194 (109–199) / 120 | 393 (324–394) / 60.51 | 617 (607–620) / 46.19 |
| 524288 | 64 | 188 (129–192) / 440 | 314 (245–397) / 308 | 998 (624–1029) / 96.44 |
| 524288 | 256 | 194 (185–194) / 1513 | 252 (238–339) / 1143 | 1005 (626–1019) / 323 |

所有 144 行错误数为 0。逻辑并发 16 的 IPC JSON 中位吞吐约为原 HTTP 路径的 9.7、10.0、4.0、2.0 倍（对应四个尺寸）；这是所测产品路径比较，包含验证、对象构造和解析差异，不是 Named Pipe 相对 TCP 的纯传输倍数。小消息 bytes 并非每个点都比 JSON 快，不能从格式名称推出性能。

并发 16 的 CPU/分配辅助证据如下。CPU 是每成功调用的三轮中位数，分配统计有 Stats RPC 的少量成本；不是隔离业务函数的 benchmem。

| payload B | 模式 | Node CPU µs/成功 | Go CPU µs/成功 | Go 分配 B/成功 |
| ---: | --- | ---: | ---: | ---: |
| 256 | HTTP JSON | 500.5 | 218.5 | 6987 |
| 256 | IPC JSON | 44.0 | 54.1 | 2491 |
| 256 | IPC bytes | 46.2 | 56.2 | 2487 |
| 4096 | HTTP JSON | 877.5 | 454.5 | 31018 |
| 4096 | IPC JSON | 100.5 | 100.4 | 11651 |
| 4096 | IPC bytes | 51.3 | 60.2 | 11635 |
| 65536 | HTTP JSON | 2235.8 | 1627.5 | 353527 |
| 65536 | IPC JSON | 664.9 | 735.9 | 149874 |
| 65536 | IPC bytes | 322.7 | 243.2 | 149698 |
| 524288 | HTTP JSON | 7415.5 | 4666.4 | 2668615 |
| 524288 | IPC JSON | 3405.7 | 3928.0 | 1070321 |
| 524288 | IPC bytes | 2497.9 | 1488.2 | 1069445 |

Go CPU/RSS 取真实 Go PID 的 Windows Get-Process；不是把 Node CPU 当作 Go CPU。Go 每行新进程，lifetime peak RSS 跨行范围：HTTP 17.6–46.5 MiB、IPC JSON 16.6–25.1 MiB、IPC bytes 17.8–23.0 MiB。基线含生产控制和路由组件，而原型是 fixture，不能把全部内存差归为传输差。

Node driver 跨行复用，采样 peak RSS 包含预热和之前分配的保留；HTTP/IPC JSON/IPC bytes 分别约 223.6–475.7、202.1–440.8、214.5–444.1 MiB。这些是进程 gauge，不能当作单次调用、单个用例增量或泄漏证明。Go 分配/GC 来自计时外的 runtime.ReadMemStats，Go CPU 采样也在计时外；采样与测量边界并非纳秒级对齐。

原型实际峰值：执行 64、在途 64；JSON 输出排队 3670198 B、bytes 输出排队 2097256 B，均在 8 MiB 以内。HTTP 无等价内部队列计数，原始数据以 null 表示，不能把缺失值写成 0。8 MiB 是 writer 预算，不是包括 handler 内部任意分配在内的整个进程内存上限。

## 相同报价业务：JSON 与应用 Protobuf

业务统一为 int64 字符串账户、quantity=2、单价 125、附件原样返回。两种 Go 适配器调用相同 `quoteResult`；JSON 使用十进制字符串和数字数组，Protobuf 使用 int64/bytes。编码大小不同是应用表示的差异；端到端包含 npm 编码/解码、Bridge 校验和 Go 适配。所有 24 行零错误。

| 附件 B | 并发 | 格式 | 请求/响应 B | 成功/s 中位数（范围） | P50/P95/P99 ms 中位数 |
| ---: | ---: | --- | --- | --- | --- |
| 256 | 1 | JSON | 575/581 | 2601 (2451–2682) | 0.38/0.52/0.72 |
| 256 | 1 | Protobuf | 271/272 | 3941 (3864–5139) | 0.25/0.34/0.46 |
| 256 | 16 | JSON | 575/581 | 5584 (5392–9299) | 2.71/4.05/5.46 |
| 256 | 16 | Protobuf | 271/272 | 11387 (10951–13444) | 1.36/2.11/3.01 |
| 65536 | 1 | JSON | 131135/131141 | 22 (20–40) | 47.15/55.44/63.39 |
| 65536 | 1 | Protobuf | 65552/65553 | 154 (152–155) | 6.23/9.31/11.61 |
| 65536 | 16 | JSON | 131135/131141 | 30 (28–57) | 526/605/634 |
| 65536 | 16 | Protobuf | 65552/65553 | 170 (165–250) | 93.78/108/122 |

Node application codec-only 每项另运行约 1 秒一次，非三轮独立统计；这些微测量仅作归因线索，排除 IPC 和 Bridge JSON 校验。平均 encode/decode：256 B 附件 JSON 3.7/5.3 µs、Protobuf 1.7/21.1 µs；65536 B 附件 JSON 925.0/1243.4 µs、Protobuf 139.2/5556.3 µs。Protobuf 解码后转成普通数组在本配置更慢，不能声称其编解码全面更快。大数字数组的 Bridge 校验和 Go JSON 适配成本也进入端到端数据，需在生产阶段分析，而非将全部收益归于传输。Go codec-only 未单独测量。

## 混合消息、取消和慢读方

16 个逻辑调用方，三种负载都使用同一 FIFO admission=15：small 256 B、large 512 KiB、mixed 每 10 个 operation 为 9 small + 1 large。比例是调用数量，不是字节带宽。每行新 Go 进程；三轮范围如下，全部零错误。

| 模式 | 负载 | 成功/s 中位数（范围） | small P99 ms | large P99 ms |
| --- | --- | --- | ---: | ---: |
| JSON | small | 16461 (15266–17643) | 2.55 | — |
| JSON | large | 244 (235–291) | — | 79.69 |
| JSON | mixed | 1964 (1415–1985) | 18.14 | 24.28 |
| bytes | small | 18966 (18448–19041) | 1.60 | — |
| bytes | large | 711 (681–731) | — | 42.98 |
| bytes | mixed | 4765 (4055–5252) | 9.64 | 11.29 |

小消息尾延迟约增为 7.1 倍（JSON）/6.0 倍（bytes）。此数据包含单字节流、writer、共享事件循环和 FIFO 等待的综合影响，不隔离为操作系统队头阻塞。首版保留单连接和 1 MiB 帧上限，不在没有应用延迟 SLO 的情况下加入连接池；后续保留混合负载回归。若生产场景要求大消息繁忙时仍维持小消息低毫秒 P99，应单独设计并验证有限通道隔离，不能宣称单连接消除了此影响。

取消风暴：每轮 3 波 × 64 个真实 wait handler，先由独立诊断连接确认 executing=64，再同时取消。三轮合计 576 次取消均得到 cancelled，回收观察约 10.75–23.58 ms；每波之后执行/在途回到 0，echo 恢复。峰值执行=64，取消输出排队峰值 636 B。另有可控阻塞的 Go 回归测试，证明忽略取消的 handler 在实际返回前仍占执行信用；提前归还信用的变异实现会让第二客户端错误执行业务并使测试失败。

慢读方：每轮发送 24 × 512 KiB 并暂停读取 2.3 秒，三轮都被关闭，独立会话仍可 echo。输出队列峰值 7864710 B < 8 MiB。Node 恢复读取后约 2309–2326 ms 才观察到 close；这不是服务端恰好 2 秒关闭的精确计时，也不能区分本次由队列满还是 writer deadline 先触发。

## 原始过载：必须独立解释

该场景无 FIFO admission，每次立即拒绝后仅等待 1 ms 再尝试。所有错误种类均为 overload；成功、拒绝和吞吐分开保存。三轮中位数：

| payload B | 逻辑并发 | 成功 req/s | 拒绝率 | 实际执行峰值（三轮最大） |
| ---: | ---: | ---: | ---: | ---: |
| 256 | 64 | 16804 | 0% | 64 |
| 256 | 256 | 639 | 97.20% | 15 |
| 524288 | 64 | 145 | 97.92% | 3 |
| 524288 | 256 | 65 | 99.55% | 2 |

这不是稳定承载 256 个 wire 请求的证据。大量快速拒绝使 Node 花时间处理 Promise/重试，Go 反而未充分执行；有界容量保证没有等于高效调度。生产客户端必须提供有界等待、字节信用和含排队的截止时间，不能依赖应用对 overload 紧密重试。

## 正确性、依赖与平台证据

实现包括 TS/Go 固定字节向量、所有切分点/合帧/EOF、坏长度/坏字段、有界写队列、握手 nonce/session/身份、随机私有 endpoint、乱序请求、panic、断线、取消/完成竞态和字节所有权。修复了响应先于 write callback 导致的双释放/假过载风险；未发送请求不发送 CANCEL；自定义 TypedArray iterator/buffer/byteLength 不执行；非字符串 ERROR.kind 视为协议损坏。

真实 npm protobufjs + Go protobuf 已验证超过 JS 安全整数的 int64、含零 bytes、嵌套和 repeated 字段；畸形 Protobuf 留在应用 input/decoder 层，Bridge 本身不读 schema。ReScript 在独立 npm 安装应用中真实编译，运行 JSON、bytes、取消及 Protobuf，未另建协议。

| 依赖 | 版本与已核对事项 |
| --- | --- |
| go-winio | v0.6.4，MIT；要求 Go 1.26.0；byte-mode、当前用户保护 DACL 经实际 OS handle 检查，占名不能替换原服务 |
| x/sys | v0.49.0，BSD-3-Clause；Windows 传递构建依赖 |
| Go protobuf | v1.36.12，BSD-3-Clause；仅应用业务使用 |
| protobufjs | 8.8.1，BSD-3-Clause；仅应用 npm 使用 |
| ReScript / runtime | 12.3.1；真实编译及独立安装，不依赖 workspace 提升 |
| 生成工具 | protoc 37.0、protoc-gen-go v1.36.12；生成代码已提交，Bridge 不提供生成器 |

protoc Windows zip 的官方资产摘要与本地 SHA256 一致：`52c6d9c7e3172f1b4fdd4fe4701f6f743acd95a0cb8cbc8d780cf540ce98ec54`。go-winio 的本机拒绝远程和排他创建从所用版本源码核对；没有实际远端主机攻击测试。应用 go.mod/go.sum/go.work 的 hash 在普通 readonly、workspace readonly、vendor 构建前后不变；不自动为已有用户应用安装依赖或提升 go directive。

实际运行平台只有 Windows/amd64。Linux/macOS 仅 readonly 交叉编译成功，未执行 UDS 权限/清理/性能验收；本机没有 WSL/Docker 可代替实际系统。Go race detector 未运行：当前 CGO 关闭，且没有 C 编译器。普通 Go test 通过不能写成 race 通过。

## 验证与审查记录

每个实现步骤有失败→通过记录：帧/传输先缺实现失败；调用层初期发现未发送请求 CANCEL；真实编译暴露 ReScript 语法；嵌套字段先失败后修复；有界指标、队列 JSON 提前拒绝、write callback 竞态和半帧读取均有定向回归。最终补充 8 个失败用例后实现字节硬化、严格错误类型、相同业务报价和负载工具。Native Node import 测试先复现 Vitest 转译掩盖的入口错误，再改为注入已编译 transport，试跑及回归转绿。

任务 1/2 有独立规格和质量审查；冻结版 `2fba107` 的 Node、Go、benchmark 又分别经过三份独立只读审查，发现的问题均有上述跟进。最终 `b606c72` 的补充工具和修复由主代理复核、测试；再次独立复审未能启动，未声称独立复审通过。生产接入前仍需完成这项复核。

一次完整测试出现连接生命周期用例的 15 秒外围超时；随后 Go 包重跑通过。核对该用例各阶段允许预算合计 16.8 秒，外围现为 20 秒，2 秒握手/半帧/写入协议门限未放宽。不将这个偶发现象解释成已经证明的某一底层性能原因。

最终实际执行：

- `pnpm test`：退出 0，十个包共 55 个测试文件、547 个用例通过（含 CLI Bridge 更新/rollback 回归）。
- `pnpm typecheck`：退出 0；fixture/client/PoC 测试另以 TS7 strict、NodeNext、allowJs/noEmit 配置检查，退出 0。首次命令的 PowerShell 数组传参不正确，改为临时 tsconfig 后执行；类型缺口修复后通过，不把错误命令算作通过。
- `pnpm build`：十个包构建通过；最后仅修改补测入口和文档，生产包源没有变动。
- `node scripts/structure/check.mjs`：168 个代码文件通过；`git diff --check` 没有空白错误。
- quote/load native Node smoke 均退出 0；四份正式测量退出 0，并对 complete、行数、组数、错误/恢复状态和源提交做二次核对。原始数据复制进仓库后 SHA256 与测量输出一致。
- 本轮没有运行 `pnpm verify:packages` / `pnpm verify:install`，没有修改生产包清单、构建或分发脚本；独立 fixture 的真实 npm ci / readonly / workspace / vendor 不等同于十包仓库外安装验收。

本轮中断压测临时目录的手动清理曾被自动审批拒绝（仅返回 blocked by policy），未换工具绕过删除。相关进程已停止，目录 `C:/Users/ADMINI~1/AppData/Local/Temp/polyroute-ipc-app-GHwDtB` 保留。正式测量进程均已正常退出。

## 阶段 B 的具体输入

1. 保留 JSON/bytes 两个接口和应用拥有的 Protobuf；默认持久单连接，无 codec/schema/GraphQL 层。
2. 将等待队列、wire 在途、payload 信用和 writer 预算分开；写回调可释放 writer，但不能释放已发送请求的调用信用。取消后仍等 Go 终结响应才归还 wire/payload 信用，无自动重放。
3. 客户端内置有界 FIFO 和截止时间；正常压测的外部 admission 不能冒充 SDK 能力。大消息保留信用直到终结，以避免瞬间发出过多 payload。
4. JSON 数字数组路径需分析校验与编解码成本，bytes 接口继续拒绝共享/可执行输入并同步快照；没有零复制承诺。
5. Windows 构建显式预检 Go directive、go-winio 和工具链；已有应用不兼容则诊断阻止发布，不改 go.mod/go.work。
6. 阶段 C 再做注册、启动、Node-only 更新、Go 更新、恢复和 rollback；阶段 D 再验证原生 Fastify Mercurius 与十包仓库外安装。

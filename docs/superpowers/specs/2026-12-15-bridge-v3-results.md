# Bridge v3 本地实现与验证

日期：2026-12-15。工作树：E:/CodexTrees/polyroute-bridge-v3-20261215/polyroute；分支：codex/bridge-v3-20261215。

重新 fetch 后 origin/main 仍为 c93f483。分支包含此前的恢复闭环、可信上游代理和启动取消修复；当前工作扩展 Bridge v3。公开入口仍为 HTTP/1.1，证书、TLS、HTTP/2、HTTP/3 由前置代理负责，不实现原生 TLS/QUIC。

## 已实现

- 保留严格 v2 unary 帧和 endpoint 描述；在独立 HELLO 中协商 v3 对称会话。旧 v2 Gateway 的 unary 兼容只重试握手，不重放业务请求。Go register 要求完整 v3 能力，缺少能力不能 ready。
- Node facade 提供 registerJson/registerBytes/registerStream、stream；插件完成初始化后冻结目录。独立 standalone 客户端维持原 v2 unary 合同。
- Go register 使用六方法结构接口和标准 context/io；构建发现、正式启动按名称和模式核对目录。重复、nil handler、注册期间的 Bridge 出站调用均阻止构建。
- 应用自有 helper 支持 Go 文件路由。公开 Go 请求和 Node 发起的 Go operation 都捕获具体 session，不按最近连接选择实例，也不把旧调用转发到新连接。
- Supervisor 为每个 Node child 分配独立 instance ID；启动、ready、activate/reload 和确认传递身份。新版控制协议显式声明支持，旧 Gateway 不接收新字段或新命令行参数。
- Node-only 更新保持 Gateway；旧 Go 请求在有限排空窗口回调旧 Node。Gateway 恢复保留健康 Node 并重新绑定。空闲 v3 IPC 断开后重新认证冻结目录，旧调用失败且不重放。
- bytes stream 双向各 64 KiB 窗口/单块，每会话 32 流、Go 进程 64 流，8 MiB 共享 payload/流预算。已承诺的接收窗口提前计费；写 buffer 到实际写完前仍计费。
- 独立控制 writer 预留、逻辑半关闭、取消、终态/ACK 校验。CREDIT 与终态、DATA 与 HALF_CLOSE/ERROR 保持本流顺序；ACK 写完才释放 wire 流记录。已收到的成功结果不会被 ACK 写失败覆盖。
- ReScript bindings 使用同一客户端、原生异步迭代器和回调的 Promise 包装；覆盖真实 Go/Node 双向流、JSON 回调及 Protobuf opaque bytes。

## 关键回归证据

先复现再修正的边界包括：unary 占用已承诺的接收窗口、Go 响应写完前提前释放请求额度、HALF_CLOSE 抢在排队 DATA 之前、远端业务错误被误报为 context.Canceled、同一次读取中 CREDIT 排到 ACK 之后、ACK 尚未写完就释放流额度，以及 ACK 失败覆盖成功结果。

真实 Windows Named Pipe 进程测试覆盖大于 2 MiB 的 Go 流和反向流、64 流进程额度、取消/超时、同 session 并行调用、不同 Node 实例、不关联后台 context、IPC 空闲重认证、文件路由回调、Node-only 更新、Gateway 恢复、Go 更新和 rollback。Go module/workspace 元数据保持只读。

额度测试通过独立进程控制通道观察实际 lease/execution 数量，不使用会抢占被测额度的 unary 同步屏障。更新测试等待代次完成提交，不把新 PID 与尚未提交的旧 generation ID 混为同一次已完成发布。

## 验证记录

Windows x64，Node v24.13.0，Go go1.26.3。

| 检查 | 结果 |
| --- | --- |
| pnpm build | 通过 |
| pnpm typecheck | 通过 |
| pnpm check:structure | 通过，263 个代码文件 |
| pnpm test --reporter=verbose | 退出 0；108 个文件、909 项通过，6 项条件跳过 |
| pnpm verify:packages | 最终十包名称、入口、文件列表通过 |
| pnpm verify:install | 最终十个 tarball 仓库外安装及三语言/Bridge/更新/rollback 通过 |
| git diff --check | 通过；包含已暂存新文件的检查在提交前再次执行 |

详细最终测试日志位于本工作树 .codex/bridge-v3-complete-tests.log；安装复验位于 .codex/bridge-v3-install-final.log 和 .codex/bridge-v3-packages-final.log。中间失败运行不作为最终通过证据。一次旧 Bridge 回滚在早期全量中出现底层 fetch 失败，同一用例单独、组合及最终全仓复跑均通过；保留失败端点诊断，没有据此增加业务重试。

## 验证边界

没有在 Linux/macOS 实机执行 UDS 权限/清理，也没有执行 Go -race；Windows 结果不替代这些检查。最终独立分支审查未取得结论，当前为本地代码核对与实际测试，不标记独立审查通过。未执行远端 CI、npm publish 或合并 main。

Supervisor 强杀后的接管、多实例 HA、跨 Node 迁移、持久续传、自动业务回滚、证书自动申请/热轮换均不在此实现范围。

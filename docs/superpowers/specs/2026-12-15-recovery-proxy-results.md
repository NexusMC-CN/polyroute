# 恢复闭环与可信代理本地验证结果

日期：2026-12-15。基线 `c93f483`，恢复与可信代理实现冻结点 `5c44b4b`。工作树为 `E:/CodexTrees/polyroute-runtime-recovery-20261214/polyroute`，分支 `codex/runtime-recovery-20261214`。

## 已实现范围

- 受管理 Bridge facade 在会话失效后仅为后续新调用重新认证；原排队、在途调用失败且不重放。原始 standalone v2 client 仍为单会话。
- Node、私有 Gateway、稳定 Ingress 按依赖顺序同代次恢复，不重新构建、不改 current 指针。存活进程须连续失败至少三次且跨度五秒；失败退避封顶三十秒。
- reload / switch 丢失确认后保留同一具体候选；pending Node 期间 Gateway 退出可移交恢复，Ingress 退出或持续控制失败可恢复至同一候选。未登记的失败候选会被清理。
- 恢复操作二十秒截止，保留最多十秒清理空间；单进程停止尝试最多三秒。close 取消恢复并尽力清理全部已跟踪进程。
- `ingress.trustedProxies` 默认空名单。只有命中名单的直接 TCP peer 可提供单一 XFF IP 和 `http|https` XFP；异常返回 400，未受信来源的转发头被忽略。来源经独立认证字段传给 Go / Fastify，不伪造 Go TLS 状态。
- 信任名单冻结于应用启动。watch 修改只给出去重的重启诊断，不发布代次；入口故障恢复维持原策略。部署配置文件从业务快照排除，已解析的业务配置仍参与构建身份。

公开入口保持 HTTP/1.1；HTTPS 证书、H2/H3 由外部代理承担。项目未加入原生 TLS、QUIC 或证书管理。

## 实际验证

Windows x64、Node 24.13.0、Go 1.26.3 本地执行：

| 检查 | 观察结果 |
| --- | --- |
| `pnpm build` | 通过，十包构建 |
| `pnpm check:structure` | 通过，246 个代码文件 |
| `pnpm typecheck` | 退出 0 |
| `pnpm test`（5c44b4b） | 98 个文件、851 项通过、6 项条件跳过，全部工作区包退出 0 |
| `pnpm verify:packages` | 十个包名称、入口、文件列表通过 |
| `pnpm verify:install` | 十个真实 tarball 仓库外安装，三语言 HTTP、Go 注册、Bridge、资源更新和 rollback 通过 |
| `git diff --check` | 通过 |

详细输出位于本工作树 `.codex/proxy-verified/`。测试使用生成的真实入口、Gateway、Node 子进程；覆盖默认拒绝伪造来源、可信 HTTPS/IPv4/IPv6、异常及重复头、应用重启生效、watch 不发布、入口恢复不重载信任策略，另有 CIDR 和私有字段校验。

首次最终回归发现 pending recovery 测试只等待 OS PID 消失、未等 ChildProcess exit 状态。补齐事件状态等待后，四文件十项定向复验通过；后续上述全仓回归通过，未放宽生产门限或断言。

最终本地核对另复现了“等待前已取消、之后 IPC 回调失败”的未处理 rejection：先挂接 readiness promise 的处理器再检查取消信号后，该用例及预算/关闭回归三文件五项通过（31.68 秒），构建、结构与类型检查重新通过。此后续单点修复未再重跑整仓安装矩阵；不能将 5c44b4b 的全量结果写成该后续提交的整仓重跑结果。

## 审查与验证边界

恢复 facade 与 pending 事务修复获得了独立定向审查；最终全分支独立审查助手在开始审查前因服务错误退出，未获得其最终通过结论。后续关闭预算、取消边界和可信代理由控制者本地核对及实际测试验证，不声称完成独立最终审查。

未启动真实 Nginx/Caddy TLS listener；这里验证的是 PolyRoute 的来源信任合同。未执行本分支远端 CI、Linux/macOS 实机、Go race 或 npm publish。Windows 结果不替代其他平台。Supervisor 强杀接管、多实例 HA、业务流跨进程迁移仍不在恢复保证中。Bridge v3 stream / Go→Node 的实现位于后续独立工作树，不能视为本阶段已交付。

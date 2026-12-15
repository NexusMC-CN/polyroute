# PolyRoute 文档

当前仓库版本为 `0.3.0`。本轮整理发行元数据与使用文档，npm 发布和发行 tag 尚未执行；公开入口仍为 HTTP/1.1，HTTPS 由前置代理终止。完整范围见 [0.3.0 版本说明](releases/0.3.0.md)。

## 开始使用

| 目标 | 入口 |
| --- | --- |
| 了解框架、配置、三语言路由与原生插件 | [项目 README](../README.md) |
| 跑通源码示例或创建应用 | [快速开始](quickstart.md) |
| 安装 npm / Go 业务依赖与管理运行期资源 | [依赖指南](dependencies.md) |
| 构建、启动、配置 HTTPS 代理与安排维护 | [部署指南](deployment.md) |
| 从预览版升级并保留回退路径 | [升级指南](upgrade.md) |

## 功能指南

| 主题 | 内容 |
| --- | --- |
| [稳定入口与应用代次](runtime.md) | Go / Node 更新、同代次恢复、可信代理、停止预算与保证边界 |
| [Go Bridge](bridge.md) | v2 unary、受管理 v3 双向 stream、Go→Node 回调、ReScript 与旧接口迁移 |
| [公开流式路由](streaming.md) | Fastify / Go WebSocket 与 SSE、代理转发、背压与断开生命周期 |
| [原生 cgo](cgo.md) | 工具链、native 文件、构建身份、系统库与缓存 |

## 版本与历史资料

- [0.3.0 版本说明](releases/0.3.0.md)：当前交付范围、发布状态与未执行的验证。
- [开发进度](progress.md)：按日期保留各轮实现与验证快照。
- [Bridge v3 实现与验证](superpowers/specs/2026-12-15-bridge-v3-results.md)：已有实现阶段的 Windows 结果与平台限制。
- [恢复与可信代理结果](superpowers/specs/2026-12-15-recovery-proxy-results.md)：该冻结范围的行为与验证边界。
- [运行时恢复任务报告](superpowers/sdd/2026-12-14-runtime-recovery/task-2-report.md)、[停止预算任务报告](superpowers/sdd/2026-12-14-runtime-recovery/task-3-report.md)：分任务实现记录。
- [早期能力盘点](superpowers/specs/2026-12-13-release-milestones-design.md)、[最初设计规格](superpowers/specs/2026-12-10-polyroute-preview-design.md)：历史决策依据，不代表当前所有功能的状态。

当前使用方式以 README 和本目录主题指南为准。`superpowers/specs/`、`superpowers/plans/`、`superpowers/benchmarks/` 与 `superpowers/sdd/` 保留各自日期、版本和提交的上下文；历史命令或测试数字不能当作 `0.3.0` 的新验收。

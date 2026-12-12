# 公开流式路由、Go 依赖与 Bridge C 接入

日期：2026-12-12。用户已确认 WebSocket/SSE 只覆盖公开路由；Bridge 保持 unary JSON/bytes。基线是阶段 B 提交 `0b48728`，执行分支 `codex/ipc-runtime-streaming-20261212`，沿用已有隔离工作树。

## 采用的接口

公开 Node 路由组合 Fastify 原生插件和 handler；ReScript 使用同一运行时 binding。Go 公开路由继续使用普通 `net/http` handler。Gateway 同一公开端口代理 WebSocket Upgrade 和 SSE，不新增流式路由 DSL、协议插件系统、workspace 包或 Bridge 流协议。

Go 依赖采用原生模块流程。提供显式的 `polyroute go get <module@version...>` 入口，安装操作在配置的 Go module 上运行 Go 命令并正常更新 go.mod/go.sum。build/dev/start 仍只读，不静默安装、升级 go directive 或重写 go.work。新建项目可以预先声明框架需要的固定依赖；已有项目缺依赖时输出准确的安装指令。

Bridge C 按[已有五任务计划](../plans/2026-12-12-go-bridge-ipc-runtime-migration.md)接入：配置与编译 registry、startup v2、异步 facade、握手完成后的 rebind ACK、更新/恢复/rollback 和旧 API 迁移。业务 Go 包显式导出 context/bytes handler，应用自己处理 Protobuf 等编码。

## 比较与选择

1. 采用各运行时原生 HTTP/流能力与 Go module 工具，保留现有路由和进程边界。接口最少，依赖可直接被 Go 编译器使用。
2. 不采用单独的 WebSocket/SSE 服务端口，因为会绕过 Gateway 的公共路由和更新边界。
3. 本轮不扩展 Bridge 流式协议；公开路由与服务端内部调用的生命周期和容量语义不同，用户已选择前者。

## 流生命周期与保护

必须保持 ResponseWriter 的 Flush/Hijack/Unwrap 能力，避免代理层缓冲 SSE 或拒绝 WebSocket。握手和普通请求仍受启动/请求预算约束，长流在确认协议响应后保持活跃；不能仅凭未经验证的请求 Accept 头绕过普通请求保护。客户端断开应取消上游，错误或拒绝握手不能进入其他语言路由。

沿用当前主分支的路由所有权：Gateway 是唯一公开入口并匹配 Go 路由，其余交给 Fastify 选择 Node、应用和已冻结的插件路由；不重新引入旧的 Gateway 选定 Node Route ID/params 传输。保留原生目录身份/params 验证及私有 header/token 隔离。HTTP、WebSocket 和 SSE 共用冲突检查与同一公开端口。

流连接不跨进程迁移。Node-only 更新仍不重启 Gateway，candidate 健康检查成功后才停止旧 Node；旧流可能关闭，客户端按原生协议重连。Go 更新或崩溃恢复可能中断旧流和公网端口，仍需保留旧 executable/Node/generation 以完成失败恢复或 rollback。关闭有界，不允许活跃长流让 supervisor 无限等待。

实施结论与逐项证据见[阶段 C 验收记录](2026-12-12-go-bridge-ipc-runtime-c-results.md)。Linux/macOS UDS 实际运行与 Go race 仍保留为平台门槛。以下勾选标记本轮已完成的集成工作；跨平台实际运行验收仍见状态说明。

## 执行与文件边界

- [x] Go C：operations 配置、依赖准入、生成 registry/IPC 模板、startup 实例身份；Go 源与模板由独立实现者负责。
- [x] Node/shared/CLI C：生产启动解析切到 v2，异步连接后安装稳定 facade，串行 rebind 并在握手成功后 ACK，更新 ReScript binding。
- [x] 依赖：显式 Go 安装命令、新项目声明、有效模块路径与 workspace 检查、失败诊断；证明第三方依赖被路由实际导入和使用。
- [x] 流路由：先重现真实公开端口 WS/SSE 缺口，再补齐 writer/代理和测试，避免覆盖其他实现者的文件。
- [x] 集成：迁移旧 request/config 示例、现有 Bridge 测试与安装验收，保留 A 的历史测量及其冻结版本说明。
- [x] 评审与验证：独立规格/质量审查、全部测试/类型/构建/打包安装、Windows 实跑与 Unix 条件门槛分别记录。

## 验收

真实 WebSocket 客户端完成公开端口握手与双向消息；SSE 首个事件在响应结束前到达并可取消；分别覆盖 Node/Fastify 与原生 Go。真实应用安装第三方模块后，Go 路由可编译并返回来自依赖的结果。Bridge JSON/bytes、Fastify 插件启动顺序、ReScript、Node-only 更新、Go 更新失败恢复、同 artifact 崩溃重新握手及 rollback 逐项做黑盒测试。

原目录未提交的 control.go 保持原样；不以复制该用户改动代替独立修复。未经用户授权不推送、创建 PR 或合并。

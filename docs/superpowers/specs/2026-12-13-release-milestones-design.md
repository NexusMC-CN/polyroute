# PolyRoute 两阶段预览版本范围与能力盘点

日期：2026-12-13。盘点基线：远端 main `2c86fa395c5b0ff72c46298639d4c603f26715c2`。用户确认先开发 `0.1.0-preview.1`，再开发 `0.2.0-preview.0`。截图中的建议作为需求材料，不作为实现状态或测试证据。

## 产品约束

保留十个现有包名与原生 Fastify / net/http 使用方式。PolyRoute 管理构建、进程、跨运行时边界与代次，不为具体第三方 npm / Go 包维护专用适配分支。不改写用户模块文件；显式安装依赖是独立操作。业务事件持久化、数据库回滚、WebSocket 状态迁移不作框架保证。

## 能力清单

状态为基线源码与现有测试的静态盘点；“已有”不代表本轮重跑通过。“部分”明确区分框架责任与应用责任。

| ID | 能力 | 基线状态 | 归属与下一步 |
| --- | --- | --- | --- |
| R01 | HTTP/1.1、连接复用、公开请求来源 | 已有 | preview.1 回归 Gateway proxy 测试 |
| R02 | 原生 TLS / HTTP/2 入口配置 | 未提供 | 独立后续范围；当前上游 TLS 终止边界不变 |
| R03 | 请求体限制、请求建立/普通请求超时、Header 限制 | 已有 | preview.1 回归 limits / middleware / stream |
| R04 | 流式响应、SSE Flush、客户端断开传播 | 已有 | preview.1 回归真实公开端口 |
| R05 | 大文件上传下载、Range | 部分 | 原生 handler/库负责语义；不新增框架文件服务层 |
| R06 | 背压与慢客户端资源边界 | 部分 | 原生流 + Bridge 有界队列；长期内存曲线尚无完整验收 |
| R07 | Go / Node 共享 middleware、上下文 | 已有 | 保持 Gateway 边界顺序与错误行为 |
| R08 | SSE event/data/id/retry 编码 | 部分 | 应用使用原生 API/库，框架保证透传 |
| R09 | SSE 心跳、Last-Event-ID 与恢复策略 | 部分 | 头与事件透传；存储、补发和幂等由业务负责 |
| R10 | WebSocket Upgrade、双向字节、文本/二进制 | 已有 | preview.1 回归公开 Go / Node 路由 |
| R11 | WebSocket 分片期间 ping/pong、断开 | 已有 | 现有真实库测试；协议由应用库实现 |
| R12 | WebSocket 子协议、消息上限、压缩 | 部分 | 应用库配置；不能以代理支持替代逐项验收 |
| R13 | Node-only 更新、旧 SSE/WS 关闭预算 | 已有 | Gateway PID 与 Go artifact 保持不变 |
| R14 | Gateway 普通 HTTP 排空与有界关闭 | 缺失 | preview.1 补认证控制关闭、等待请求与强制退出 |
| R15 | Liveness、Readiness、候选身份对账 | 已有 | preview.1 回归；业务依赖健康由应用提供 |
| R16 | 统一生命周期和错误诊断 | 部分 | 保留原生 hooks、现有 Bridge 错误分类；不新增生命周期 DSL |
| R17 | Request/Trace ID、metrics、分布式 tracing | 部分 | 应用原生日志/hooks 可接入；框架统一观测接口为独立后续范围 |
| R18 | 最大连接数、内存预算、全局并发限制 | 部分 | 已有 Bridge 容量边界；公网通用配额尚非完整合同 |
| B01 | UDS / Windows Named Pipe、本地鉴权 | 已有 | preview.1 回归正式模板与真实进程 |
| B02 | 二进制帧、Request ID、多路复用 | 已有 | 保留现有 v2 协议，不重复建立 Bridge |
| B03 | unary JSON / bytes、TS/ReScript 共享客户端 | 已有 | preview.1 回归 bindings 和公开 facade |
| B04 | Protobuf 二进制互操作 | 已有 | 应用编解码后传 bytes；框架不持有 schema |
| B05 | AbortSignal、deadline、结构化错误 | 已有 | 协作取消，不保证终止忽略 context 的函数或撤销副作用 |
| B06 | 有界 pending/writer、执行信用与容量回收 | 已有 | preview.1 回归取消/拥塞边界 |
| B07 | Go 更新、崩溃恢复、rollback 时 Bridge rebind | 已有 | 在途调用不重放；preview.2 重新定义跨代次兼容绑定 |
| B08 | Server / Client / Bidirectional Stream、事件 | 缺失 | 用户已确认另立后续里程碑，不进入 preview.2 首轮交付 |
| B09 | 自动 Codec / schema 系统、共享内存 | 未提供 | 不因截图中有建议就新增；bytes 已满足自选编码器 |
| C01 | cgo 开关、CC/CXX/CGO 参数与预检 | 缺失 | preview.2 原生构建支持 |
| C02 | C/C++/头文件/平台资源完整包映射 | 缺失 | preview.2 保留 Go 构建约束与 internal 规则 |
| C03 | 工具链、目标、原生依赖构建身份与缓存失效 | 缺失 | preview.2 不复用无法证明一致的缓存 |
| C04 | 动态库运行环境与启动诊断 | 缺失 | preview.2 不替第三方修复 ABI 或安装系统库 |
| C05 | cgo 跨平台、失败保留旧代与回滚 | 缺失 | preview.2 按实际运行的平台报告，不把交叉编译当验收 |
| G01 | 不可变 generation、清单/产物身份、原子指针 | 已有 | preview.1 回归 staging / rollback |
| G02 | 独立候选准备、健康检查、失败保留旧代 | 已有 | Go 公开端口切换当前仍有短暂中断 |
| G03 | 稳定公网入口与独立 Go 应用进程 | 缺失 | preview.2 重大架构合同，保留十包和原生 handler |
| G04 | Go 更新时持续接受新请求、原子切流 | 缺失 | preview.2 候选 ready 后切流，旧代排空 |
| G05 | 老连接固定旧代、排空上限、兼容 Bridge 绑定 | 部分 | preview.1 仅现有 Node 更新；preview.2 扩到 Go 更新 |
| G06 | 完整代码代次回滚 | 已有 | 不恢复 node_modules、外部数据库或业务内存状态 |
| G07 | 无感 WebSocket/任务内存迁移、数据库撤销 | 未提供 | 明确非保证；采用客户端恢复与业务状态外置 |
| Q01 | 十包构建/类型/测试/独立 tarball 安装 | 已有 | preview.1 本轮重新执行完整检查 |
| Q02 | Linux/macOS/Windows 持续集成 | 已有 | 基线 run 49082038750 三平台 success；新提交另看 checks |
| Q03 | 吞吐/P99/取消/故障注入 | 部分 | 已有短时基线；长时慢消费者与更新压力需专项验收 |
| Q04 | 十包一致版本、init 使用发行版本、发布内容 | 部分 | preview.1 更新并验证，不执行 npm publish |

共 43 项：Runtime 18、Bridge 9、cgo 5、Generation 7、交付 4。基线状态为已有 20、部分 11、缺失 9、未提供 3，不合并“透传能力”和“业务策略”。preview.1 已补 R14 与 Q04；表内状态仍保留盘点基线，实际交付结果见开发进度。

本轮交付后，0.1.0-preview.1 已完成 R14、Q04 和完整本地验收；0.2.0-preview.0 已补 C01–C03、G03–G05 的框架实现与 Windows 本地验收。C04 的系统库/ABI 仍由部署环境负责，C05 的 Linux/macOS 原生运行仍待对应平台；B08 按用户确认另立里程碑。两版均未发布 npm，新分支未执行远端 CI。详见[本轮验收结果](../../progress.md)。

## 0.1.0-preview.1

采用现有架构的收敛方案：在维护十包版本和完成能力盘点的基础上，补齐 Gateway 有界关闭，重跑原生流、Bridge、候选失败/回滚、独立安装。相比只改版本，此方案补上已确认的生命周期缺口；相比在本版拆 Go Runtime，它避免把两个架构里程碑混在同一交付中。

Gateway 通过已有 loopback 控制 listener 的 POST /__polyroute/control/shutdown 关闭。必须验证控制 token、方法和 loopback 来源；公网不能调用。关闭时先停止公开接入，普通 HTTP 最多等待 1 秒，随后关闭剩余 HTTP/升级连接；CLI 最多等待 3 秒并强制结束不响应的子进程。退出优先停止 Gateway，再关闭其 Node/Bridge 依赖。旧二进制不支持该控制路由或控制不可达时仍可结束，不阻塞回滚。

不得声称 Go 更新无停机，不增加 SSE 存储、专用 WebSocket 协议实现或第三方依赖适配。十包统一 `0.1.0-preview.1`，init 和安装产物必须一致；更新包校验和工作区引用。

## 0.2.0-preview.0

后续按独立子项目依次设计、测试、实现：cgo 原生构建；稳定公网入口和可替换 Go 应用进程；新旧代次切流/排空/回滚与 Bridge 绑定。用户已确认 Bridge 流式调用另立后续里程碑，不进入 preview.2 首轮交付。外部反向代理可作为部署方式，但不替代用户要求的框架代次管理。

本版才允许修改“Go handler 与唯一公网 Gateway 同进程”的产品边界；仍保留编译注册表、Core 冲突校验、原生 Go handler、Node-only 复用 Go，以及发布失败旧代服务。稳定入口本身升级、进程崩溃、客户端长连接迁移分别定义保证，不统称无停机。

## 验收与交付规则

行为变更先写真实失败回归，再实现最小修复。执行 pnpm check:structure、pnpm clean、pnpm build、pnpm typecheck、pnpm test、pnpm verify:packages、pnpm verify:install 和 git diff --check。记录本轮结果及未执行平台门槛，不复制历史数量冒充新结果。开发完成与 npm 发布分开；本轮开发授权不执行 npm publish。

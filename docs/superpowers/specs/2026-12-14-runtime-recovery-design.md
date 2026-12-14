# 运行时恢复闭环设计

日期：2026-12-14。基线：main `c93f4836e0b686ca23a49d5b40acf1b652b88727`。

## 目标与交付顺序

用户已确认先补恢复闭环，随后扩展 Bridge Stream 与 Go→Node 反向调用；公网 HTTPS 证书、HTTP/2 和 HTTP/3 交给前置反向代理。上游代理的 scheme/IP 信任由独立规格处理。本规格只覆盖恢复闭环，不提前改变 IPC wire protocol。


## 已验证问题

最新 main 的 `recoverGateway()` 主要检查 Go Gateway/Ingress 的进程退出。Gateway 存活时不检查 Node 是否退出。临时真实应用中，结束 Node 后三次恢复检查均返回 false，Node 路由持续 503，Go 路由 200。

IPC client 断连后永久关闭。Gateway listener 仍存活时没有自动重新认证路径，稳定 facade 的后续调用持续 unavailable。

存活但不健康的进程不进入恢复。恢复检查和发布共用串行队列，需要明确失败阈值、退避、未收敛事务和 shutdown 的关系。

## 方案比较

1. **推荐：保留健康进程，使用 CLI 内部同代次恢复事务。** Node 故障只换 Node；Gateway 故障恢复同产物；Bridge 会话故障只重新认证会话。候选绑定、身份检查、排空继续采用已有机制。
2. 每次故障重启整个应用配对：实现较短，但扩大 Go 和健康连接的影响面，失去 Node 独立恢复的价值。
3. 新建外部守护服务：可以覆盖 Supervisor 接管，但扩大部署、凭证与发布边界，不能作为当前缺口的最小修复。

采用方案 1。恢复不编译源码，不产生新代次，不提交 current/previous 指针。

## 恢复顺序

按 Node、Gateway、Ingress 的依赖顺序检查；下层失败不能同时算作上层进程故障。子进程明确退出立即恢复。存活进程必须连续失败至少 3 次且持续至少 5 秒，才允许替换；探测成功清除瞬态失败计数。

### Node 单独故障

从当前不可变 generation 启动候选 Node，复用当前 Gateway 的 Bridge 配置；启动与就绪身份验证通过后，对当前 Gateway 重复提交同代次 Manifest 和候选 endpoint/token。确认后才更新 activeNode，并有界关闭旧 Node。

Gateway PID、Ingress PID、公开地址、四项业务身份和指针文件保持不变。不调用包含指针提交的代次发布事务，不以整代 activate 代替 Node 恢复。

### Gateway 故障

Gateway 已退出且 Node 独立健康时，恢复现有同产物 Gateway，并在认证成功后重绑 Node Bridge，不重放旧调用。Node 和 Gateway 均退出时启动完整配对。

存活 Gateway 持续不健康且 Node 独立健康时，准备同代次独立 Gateway/Node 配对。候选不能提前重绑旧 Node 的 Bridge；候选就绪后切 Ingress，确认后按旧 Go→旧 Node 顺序排空。Ingress PID 和公开端口保持不变。

旧 preview.1 没有稳定入口，恢复仍可能中断公开端口；不扩大历史产物的保证。

### Ingress 故障

当前 Gateway 独立健康时，先通过认证控制请求重新提交当前具体 Gateway 目标。暂时失配修复后保留入口 PID。入口进程已退出或控制链路持续不可用，才在有界结束后重启入口，重新绑定原公开地址；这段恢复允许短暂中断。

### Bridge 会话故障

低层 client 保持单会话、无隐式重放。仅受管理 Runtime 的稳定 facade 负责同 endpoint/token/artifact 的重新认证；直接构造的 standalone client 继续由调用者管理。

失效连接上的在途与排队调用明确失败。后续新调用等待单个受控握手，再对新会话发送一次。握手失败不会重试该业务调用；后续请求在退避期内快速失败，不反复连接。业务错误、单次 timeout/cancelled/overload 不触发重连；只有会话已不可用才触发。

成功的显式替换更新恢复目标。替换失败继续使用先前目标；shutdown 和新的显式替换使过期握手结果失效并关闭其连接。保存 facade 引用的插件无需重新取得 decorator。取消、排队和认证消耗同一调用总预算。

## 恢复事务与确认

同代次恢复前后业务身份完全相同；readiness 身份相等不能证明当前选中的 Node/Gateway endpoint。恢复事务必须保存具体候选、目标、凭证、阶段和重试时点。

reload 或入口切换已生效但 ACK 丢失时，保留可能正在接流的候选；下一轮显式重提同一目标直到确认，期间不创建额外候选，不提前清理。只有收到该次具体提交的成功响应，才完成 active 引用替换和旧进程清理。关闭会清理全部已跟踪候选。

未收敛恢复阻止 watch 发布和 rollback 开始新的切换；恢复成功后继续处理源码变化，不更新或吞掉尚未构建的输入指纹。

## 节流、预算与关闭

每个故障组件最多一个候选和一个恢复事务。失败恢复按 1、2、4、8、16、30 秒封顶退避；连续健康后重置。仅在状态转移或一次实际重试时输出诊断。

控制/就绪请求有超时；一轮恢复最多 30 秒，候选启动沿用现有 20 秒上限。验证进程报告 startup 后等待退出同样必须有界，不能在 once(exit) 无限阻塞。

恢复预算到期不代表可以关闭可能已接流的候选：保存 pending 状态，等待后续显式收敛；未确认时阻止新发布。shutdown 中止调度、等待当前有界操作退出，再按入口→Go→Node 顺序回收全部候选。

## 验收

- 真实 Node kill 后恢复 HTTP 和 Bridge 路由，Node PID 改变，Go/Ingress PID、公开地址、generation 与 current/previous 字节不变。
- 单次 readiness 失败不换进程；阈值前恢复清除计数；Node 故障导致三层 readiness 失败时只替换 Node。
- 存活 Gateway 故障使用独立候选配对；旧 Node 的 Bridge 在切流前不切换。
- Node reload 和 Ingress switch 生效后丢 ACK，候选仍存活；重复恢复使用同一候选；明确确认后才清理旧进程。
- IPC 断开后旧调用失败，新调用重新认证成功；多个请求只产生一次握手；错误、超时和取消不触发业务重放。
- 显式 Bridge 替换和 close 与重连并发时，过期连接不能覆盖新连接或在关闭后泄漏。
- 启动失败、身份不匹配、握手失败有界失败与退避；故障期间源码修改恢复后仍能发布。
- pending/退避期间 close 回收全部已跟踪进程，无新增候选。
- 回归正常 Node-only/Go 更新、rollback、Gateway/Ingress 恢复、流排空、包构建与类型检查。

## 保留边界

本阶段不实现 Supervisor 自身热替换、强杀后的孤儿进程接管、持久化发布事务、多实例 HA 或 exactly-once。应用数据库和内存状态不自动恢复；取消不撤销副作用。Linux/macOS 实机和 Go race 的验收须由对应平台执行，不以 Windows 运行代替。

## 后续子项目

恢复验收后执行已批准的对称 Bridge stream/反向调用规格和独立的受信上游代理元数据规格。PolyRoute 当前只提供 HTTP；HTTPS 证书、HTTP/2/3 由前置代理承担，原生 TLS/QUIC 暂不实现。

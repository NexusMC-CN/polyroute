# 0.2.0-preview.0：cgo 与持续服务更新

基线为 preview.1 提交 261a2cc；用户确认先完成 cgo 与 Go 持续服务更新，Bridge 的三种流式调用另立里程碑。

## 方案与边界

采用常驻 Go 入口 + 私有 Go 应用 Gateway + Fastify Node。常驻入口只做透明 HTTP/升级转发和目标切换；Go 应用 Gateway 保留编译注册表、路由决策和应用 middleware，Go handler 仍使用 net/http。相比监听器移交，这增加一跳但可跨 Windows/Linux/macOS 使用同一流程；相比依赖外部反向代理，框架可以独立验证候选、切换与回滚。私有业务 Bridge 继续使用 v2 UDS/Named Pipe，不使用 HTTP。

不增加第十一个包。运行期 Manifest 仍描述 Go/Node 业务产物；入口二进制是代次元数据中的独立不可变文件，模板内容和目标工具链进入 generation identity，不与用户 Go 业务 artifact 混淆。旧 preview.1 代次仍可启动/回滚，但跨旧架构的切换不承诺公开端口连续性。

## cgo

使用原生 Go 环境 CGO_ENABLED、CC/CXX、CGO_CFLAGS/CPPFLAGS/CXXFLAGS/FFLAGS/LDFLAGS、PKG_CONFIG 与目标平台。启用时预检编译器，实际 Go 编译和候选启动继续作为必需门槛。保留完整 route package 的 C/C++/头文件与相对资源；第三方 module 不改写。直接 cgo 路由在 CGO_ENABLED=0 时于写 staging 前拒绝，非当前平台的 cgo helper 继续由 Go build constraints 选择。

Go 环境、编译器版本、本地 C/头文件和实际 Go 依赖进入构建身份；外部系统库不自动冻结。更换外部系统库后要求显式清理 Go 原生缓存并重新构建，部署需保留对应 ABI/动态库。回滚不恢复系统库；缺库由 OS 启动失败和候选检查阻止发布。不能把环境变量声明当成编译/链接/运行验收。

## 入口与私有 Go Runtime

入口运行框架自身 Go 标准库二进制，固定公开 listener。内部应用 Runtime 使用随机 loopback 端口及独立入口凭证；客户端伪造的 x-polyroute-* 头先移除。入口注入经认证的客户端地址元数据，Runtime 仅在验证 loopback 和独立凭证后恢复 RemoteAddr，使原有 middleware 与 Fastify trusted forwarding 继续看到真实来源。

目标是不可变快照，包含 endpoint、凭证与期望业务身份。每个 HTTP 请求/升级连接只捕获一次目标。控制切换只允许 loopback、正确随机控制 token 和严格的目标 origin；先向目标私有 readiness 对账，再原子替换指针。控制凭证、入口凭证、Node 凭证与 Bridge 凭证相互独立，不落入 Manifest/日志。公网不能转发内部控制/ready 路径。

Go Runtime 的新入口模式必须由 Supervisor 显式启用；底层 buildGateway 的直接运行方式保留，避免破坏原生构建/测试调用者。独立入口升级或入口进程崩溃不属于应用 Go 更新的持续服务保证。

## 代次事务

1. 冻结并构建候选，准备独立私有 Go 与 Node，完成插件启动/Bridge 握手和清单对账。
2. 候选 Go 在私有地址激活并通过身份检查，旧公开流量继续服务。
3. 原子写代次指针，入口控制完成目标健康检查后切换新请求。失败恢复旧指针/旧目标；确认恢复后再停止候选，旧进程保留。恢复仍不确定时留存候选、阻止后续监听构建，恢复循环确认当前目标后再清理，不能把指针回退当作流量回退。
4. 提交新 active Node/Go 后，排空旧 Go 的 HTTP/升级连接，再关闭旧 Node。排空失败作为提交后诊断，不把已经提交的新代次错误地回滚。
5. Node-only 变化保持入口和 Go PID，仅更新 Go 的 Node 目标与入口的身份元数据。

旧请求的 Node 及 Bridge 保留其兼容 Go 实例；不将旧在途 Bridge 调用重新绑定或重放到新 Go。WebSocket/SSE 固定原目标，排空期限后断开；应用自行重连和恢复。

## 验收

- cgo：真实 C 文件/头文件编译并从公开 handler 返回结果；C 源码、头文件、编译 flags 改变身份与结果；禁用和缺编译器时失败且无发布；保留 module/workspace。
- 入口：鉴权失败/非法目标拒绝、身份不符不切换、真实来源头防伪、HTTP 流式与 Upgrade、普通请求跨切换完成。
- CLI：连续请求覆盖 Go 源码更新，入口 PID/公开地址不变，旧请求完成、新请求使用新代；Node-only 不重启 Go；失败候选和 rollback。
- 十包版本统一为 0.2.0-preview.0；完整构建/类型/测试/包清单及仓库外真实安装，按实际平台记录结果。

# 稳定入口原生 TLS、HTTP/2 与 HTTP/3 设计

日期：2026-12-14。实现起点为恢复闭环验收后的主工作分支。用户已确认：提供现有证书文件；只在常驻公网 Ingress 终止协议；显式开启 H3 而 UDP 无法绑定时启动失败并保留旧入口。

## 目标与不变量

一个框架自有 stable ingress 同时承载 HTTPS HTTP/1.1、HTTP/2 和可选 HTTP/3，内部仍是认证的 loopback HTTP/1.1。Go、Node 和 ReScript handler 继续使用原生 API；应用代次更新切换入口目标，不更换入口 listener。控制通道继续 loopback-only、独立凭证与 HTTP/1.1。

保留默认明文 HTTP/1.1 行为。无证书时不能静默启用 TLS，TLS 配置错误不能降级明文，HTTP/3 依赖 TLS。业务 rollback 只回滚应用代码/目标，不回滚部署证书或公网协议。

## 方案比较

1. **采用：现有 stable ingress 同进程提供 TCP TLS 与 UDP QUIC。** 共用一个 handler、目标原子指针、控制面和健康生命周期，避免两套入口暂时指向不同代次。
2. 独立 H3 进程：扩大进程与双目标切换事务，不采用。
3. 每代应用 Gateway 终止协议：让应用依赖 quic-go、增加监听器交接，破坏稳定入口的职责，不采用。

## 配置

```ts
export default {
  ingress: {
    tls: { certFile: '/run/secrets/site.crt', keyFile: '/run/secrets/site.key' },
    http3: true,
  },
}
```

`ingress.tls` 可省略；提供时必须包含两个非空路径。路径可以是相对应用根目录的文件，也可以是部署目录的绝对路径。启动时读取并验证 PEM 对，最小 TLS 版本为 TLS 1.2；QUIC 以 TLS 1.3 握手。证书必须覆盖实际访问 hostname/IP；客户端测试必须正常验证测试 CA 和 SAN，不使用跳过验证作为验收。

`ingress.http3` 默认 false，true 必须与 tls 同时配置。第一版不自动签发、续期、证书热轮换、多证书 SNI 或外部 UDP port 映射；修改入口协议或证书后需重启应用入口。运行中的 dev 发现配置变化时明确报告需要重启，不把它误当作 Node generation 更新。

TLS cert/key 路径和内容不写入 Manifest、代次指针或日志。配置引用的证书与私钥即使位于应用项目内，也必须自动从 Node snapshot 和文件观察指纹排除，避免进入不可变产物。业务配置中的普通资源仍沿用原有快照行为。

## TCP/UDP 生命周期

TCP 使用原生 `http.Server.ServeTLS`，协议集合显式包含 HTTP/1.1 和 HTTP/2。现有连接追踪 wrapper 只能包在原始 TCP listener 内部，再让 ServeTLS 创建最外层 `*tls.Conn`；不能用自定义 Conn 包住 TLS 后再交给 Serve，避免遮住 Go 的 TLS/H2 检测。

H3 使用固定版本 quic-go 的 `http3.Server` 与同一 handler、证书、目标指针。框架提前持有 UDP PacketConn，再交给 http3.Server，自己负责最终关闭。H3 不提供扩展 CONNECT、WebTransport 或基于 H2/H3 的 WebSocket；现有 WebSocket 继续经 HTTPS HTTP/1.1 Upgrade。

固定端口同时绑定同地址族的 TCP/UDP 相同数值。port=0 时先持有 TCP :0，取得实际端口，再绑定该数字的 UDP；UDP 冲突则完整关闭本轮资源并最多重试 8 次，最后失败。不能分别对 TCP/UDP 请求 :0，不能在读出端口后先释放 TCP 再重绑。

候选启动先验证配置、证书、目标 readiness，再持有 TCP 与可选 UDP。全部 listener 初始化成功后才输出 ready；证书错误、目标不健康、TCP/UDP 错误不提交 generation，不替换当前入口，不泄露半初始化资源。入口本身配置/二进制升级仍需应用重启，不承诺该场景无停机。

关闭同时停止接收新 TCP/QUIC 请求，对 HTTP Server 与 HTTP3 Server 发起有界 Shutdown；到期 Close，关闭持有的 UDP socket，并回收 Upgrade TCP connections。与 Supervisor 单子进程最多 3 秒的退出兜底一致，不能因一个 Serve goroutine 结束就让 main 提前退出并跳过另一协议的排空。

## 请求语义与可信元信息

HTTP/1.1、H2、H3 共用 handler，每个 request/stream 入口捕获一次当前 target；同一 H2/H3 连接的新 stream 可以进入新代次，已开始的旧 stream 固定旧代次。保持原始 Host、RawPath、query、响应流与原生取消；不做业务路径匹配。

TLS 在入口终止后，内部 Gateway 不伪造 `r.TLS`。入口清除客户端所有 `x-polyroute-*` 后注入独立可信 scheme 字段；Gateway 先校验 loopback 和入口 token，再接受仅 http/https 两个值，写入 request context 并删除私有头。Go 可经已文档化 helper/context 边界读取公开 scheme；Gateway→Node 的 X-Forwarded-Proto 根据该可信值设置。公开客户端伪造同名字段不起作用。

Alt-Svc 属于入口。HTTPS H1/H2 在 H3 初始化成功后写入 `h3=":<实际端口>"; ma=60`，覆盖后端的 Alt-Svc。H3 未启用时不广告 H3，停用时可返回 `Alt-Svc: clear`。第一版使用实际监听端口，不提供未经验证的 NAT 广告地址。

## 构建与身份

quic-go 固定为与 Go 1.26 兼容的 `v0.66.0`，框架维护 ingress 专属 go.mod/go.sum；构建以 GOWORK=off、GOTOOLCHAIN=local、CGO_ENABLED=0 进行，不执行任何修改用户 module/workspace 文件的命令。构建网络缓存行为与已有 Go 构建一致，不把测试依赖误描述成运行依赖。

Ingress artifact fingerprint 包含所有 ingress 源码、共享生命周期模板、框架自有 go.mod/go.sum、目标 Go 环境与构建参数。ingressArtifactId 仍参与 generation identity，不混入应用 goRegistryId。可选 HTTP3 若采用独立 Go build tags，生成器必须将实际选项、完整源文件与依赖锁纳入 identity，不允许同一 ID 指向不同实现。

证书路径、host/port、TLS/H3 开关是部署启动配置，不属于业务 Manifest。应用 Node-only 更新保持入口和 Gateway PID。运行中配置改变明确提示重启；业务 rollback 沿用当前入口协议与证书。

## 启动与控制合同

新增独立 Ingress startup parser，不继续滥用严格的 Gateway startup parser。包含入口 artifact ID、所选 target 四项业务身份、publicAddress、publicScheme、publicUrl、可选 http3Address 和控制地址；从私有 IPC/环境传递凭证，startup stdout 不含 token 或 key 内容。

CLI status 增加 publicUrl（HTTP 默认仍保留 publicAddress 兼容），所有真实测试通过 publicUrl 访问。认证控制仍在 loopback HTTP/1.1 上执行，持久健康检查核对入口身份、目标身份、协议配置及实际公开地址。

## 验收

- 真 TLS H1/H2/H3 客户端分别请求同一 Go 与 Node 路由，验证 ALPN、ProtoMajor、证书 CA/SAN 和内容；普通 fetch 成功不能代替 H2/H3。
- 单个 H2/H3 连接跨 target 切换，新 stream 用新代、旧 SSE/长响应留旧代；取消传播到原 handler。
- HTTPS 下 Fastify request.protocol=https，客户端伪造 ingress/forwarded 字段无效；内部连接保持 H1，Go r.TLS 不被伪造。
- WSS 经 HTTP/1.1 Upgrade 继续可用，H2/H3 不声称扩展 CONNECT/WebTransport 支持。
- port=0 时 TCP/UDP 数值一致；预占 UDP、错证书、缺 key、不健康 target 的启动失败有界并完整回收。
- Shutdown 同时释放 TCP/UDP，持有流在预算内结束，重启可重新绑定相同端口。
- cert/key 不进入 snapshot、generation、指针和日志；项目外 secrets 路径可用；证书失败不降级明文。
- 修改框架源码/依赖锁改变 ingressArtifactId；Node-only 不重启 Go；用户 go.mod/go.sum/go.work/go.work.sum 原样不变。
- 当前明文 H1、公开流、Bridge、Go 更新/rollback、恢复状态机与安装验收回归通过。

## 官方接口依据

- Go 1.26 Protocols / ServeTLS：https://pkg.go.dev/net/http@go1.26.0#Protocols
- HTTP/3 server / Shutdown：https://quic-go.net/docs/http3/server/
- quic-go v0.66.0 module：https://github.com/quic-go/quic-go/blob/v0.66.0/go.mod
- QUIC TLS：https://datatracker.ietf.org/doc/html/rfc9001
- Alt-Svc：https://datatracker.ietf.org/doc/html/rfc7838

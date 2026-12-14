# 反向代理下的可信 scheme 与客户端地址

日期：2026-12-14。项目基线：`c93f4836e0b686ca23a49d5b40acf1b652b88727`。

## 目标与产品边界

PolyRoute 的默认公网入口继续提供 HTTP/1.1。用户需要 HTTPS、TLS 证书、HTTP/2 或 HTTP/3 时，在 PolyRoute 前部署 Nginx、Caddy 或同类反向代理；TLS/H2/H3 由该代理终止，再经 HTTP 转发到 PolyRoute。PolyRoute 不读取、复制或保存证书/私钥，不加入 QUIC/HTTP3 依赖。

为让应用在外置 TLS termination 下读到真实 HTTPS scheme 和客户端 IP，增加默认关闭的 `ingress.trustedProxies` CIDR allowlist。没有 allowlist 时忽略所有公网转发头，并继续把客户端视为直连 HTTP peer。只接受直接 peer 地址命中 allowlist 的转发信息。

## 方案选择

1. **采用：默认不信任；按入口 CIDR 显式信任；受信 Nginx 必须覆盖写入单个规范化 client IP 与 scheme。** 安全边界清楚、实现适配现有 Ingress→Gateway 私有 token 流程，不引入证书生命周期。
2. 信任任意 X-Forwarded-*：配置简单但允许客户端伪造 HTTPS、IP 和安全策略，不采用。
3. 当前完全不接转发信息：最小实现，但 Nginx 下 `request.protocol` 会错误显示 http，Go 和 Node 看到的客户端地址为 Nginx，不满足实际代理部署需求。

采用方案 1。允许一个或多个 IPv4/IPv6 host/CIDR；CIDR 必须规范解析，默认空列表。不得默认为 loopback 或 LAN 信任，不接受 `*` 字符串。

## Nginx 请求合同

Nginx 只与 PolyRoute 本机 HTTP 地址通信。最小 proxy location 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
}
```

`X-Forwarded-For` 必须由受信代理覆盖成单个真实客户端 IP，不追加不可信客户端先前发送的值；`X-Forwarded-Proto` 只能为 `http` 或 `https`。多级代理链由最靠近 PolyRoute 的可信 proxy 先验证并规范化，不能把整条未知 XFF 链直接交给 PolyRoute。WebSocket Upgrade 需要 Nginx 的 HTTP/1.1 upgrade 转发；SSE 需要关闭代理缓冲并设置业务合适的读取超时。具体 TLS/H2/H3 listen 语法取决于部署使用的 Nginx/Caddy 版本，项目文档不承诺某一套代理版本配置。

`ingress.trustedProxies` 必须包含 Nginx 到 PolyRoute 实际连接的源 IP。相同机器上的示例配置为 `['127.0.0.1/32', '::1/128']`。如果 PolyRoute listener 绑定非 loopback 网卡，只允许专用代理地址或受控子网访问；不要让未受信公网客户端绕过反代直达应用。

## 入口解析

1. 解析 TCP peer 的 IP，绝不从 `X-Forwarded-For` 反推信任关系。
2. 若 peer 不在 allowlist：删除全部 `Forwarded`、`X-Forwarded-*`，scheme 取实际 TLS（当前原生明文入口为 http），client IP 取 peer。
3. 若 peer 在 allowlist：要求恰有一个 `X-Forwarded-For` 和一个 `X-Forwarded-Proto`。XFF 必须是单个 IP literal，proto 必须严格为小写 `http` 或 `https`；缺失、多值、带端口、host、非法 IP、逗号链或未知 proto 返回 400。配置 proxy 不按猜测降级。
4. Ingress 清除客户端的 `x-polyroute-*` 后，仅在代理已认证的 loopback 请求中注入 `x-polyroute-ingress-remote` 与 `x-polyroute-ingress-proto`。私有凭证仍单独验证。
5. Gateway 校验 ingress peer、token、remote IP 和 scheme，再将可信值绑定到请求 context。它删除外部 Forwarded/X-Forwarded 值，向原生 Go handler 提供单值、清理后的 `X-Forwarded-For` / `X-Forwarded-Proto`，并将 `Request.RemoteAddr` 恢复为真实 client IP。它不伪造 `Request.TLS`；进程内连接仍是 HTTP。
6. Gateway→Node 的 ReverseProxy 根据可信 context 值写入唯一 `X-Forwarded-For` / `X-Forwarded-Proto`。Fastify 只信 loopback Gateway；Node `request.ip` / `request.protocol` 因而分别获得真实地址和外部 scheme。

不支持用户直接设置 PolyRoute 私有 header、浏览器发送 Forwarded 来覆盖 scheme、任意 XFF 链解析或把 `r.TLS` 伪造成 TLS connection state。

## 配置、指纹和运行更新

配置在 `polyroute.config.ts/json` 使用 `ingress: { trustedProxies: string[] }`。只读应用公网 listener 的 CLI-managed Ingress 消费此字段；嵌入式 Fastify mount 仍由宿主 `trustProxy` 设置负责。

allowlist 是运行部署配置，不改变 Node 文件/插件、Go route registry、Go binary 或 immutable Manifest。Node-only 源码更新和应用 rollback 复用现有 Ingress 及信任策略。运行中的 `dev` 若发现 trustedProxies 值改变，不发起错误的 Node/Go rebuild；写一条去重诊断，提示重启应用后应用新的入口信任策略。重启前维持原策略。

现有应用默认只支持 HTTP，故不提供 certFile/keyFile、内置 TLS listener、HTTP/2/HTTP/3 或 Alt-Svc 配置。用户将 TLS 留给外部 proxy。项目 Go module 不增加 quic-go/x/net-http2，用户 go.mod/workspace 不变。

## 错误处理

allowlist 配置里的非法地址在 config parse 阶段失败；direct untrusted client 即使带恶意/多个转发头仍由当前 peer IP/HTTP scheme 处理；trusted proxy 的转发 metadata 缺失或不规范返回 400，不能回退成一个看似成功的 HTTP 请求。Ingress→Gateway token 错误仍是 401，私有字段不会出现在公网响应/Node header/诊断日志。

## 验收

- 默认无配置时 direct HTTP 和既有测试不变；伪造 Forwarded/XFF/XFP 被忽略；Node/Gateway header 只包含当前 peer 与 http。
- peer 在 allowlist 且 XFF 单 IP、XFP=https 时 Go handler 的 RemoteAddr/X-Forwarded-* 和 Fastify request.ip/protocol 分别是该 IP/https。
- 未在 allowlist 的 peer 发送同样 header 无效，不能伪装 localhost、任意 IP 或 https。
- 配置源 IP 不在 allowlist、多个/missing/invalid XFF、multiple XFP、proto injection、IPv6 malformed 均正确拒绝或清除；合理 IPv4/IPv6/CIDR 命中测试通过。
- Gateway ingress 私有 token、RemoteAddr 恢复、Node token/challenge、私有 header strip 和双 runtime route 错误/流式行为不回归。
- Node-only dev update 复用原 ingress PID；修改 trustedProxies 发过去重“重启后生效”诊断，不发布新 generation；重启后新策略生效。
- 外部代理配置示例准确说明单跳覆盖 XFF/XFP、WebSocket Upgrade 和 SSE buffering/timeouts；不宣称 PolyRoute 自身提供 HTTPS/H2/H3。

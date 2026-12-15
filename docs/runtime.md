# 稳定入口与应用代次

适用版本：`0.3.0`。[文档目录](index.md) · [部署指南](deployment.md) · [升级指南](upgrade.md)。版本整理本身不新增原生 TLS 能力。

CLI 管理的 `0.3.0` 应用由常驻 Go 入口、私有 Go 应用 Gateway 和 Fastify Node 子进程组成。入口不包含用户 Go 代码，只保留公开 listener 与后端目标快照；路由冲突仍由 Core 检查，Go Gateway 仍只匹配 Go 路由，其余请求由 Fastify 原生匹配。嵌入 app.register(polyroute) 的宿主模式不新增入口。

## Go 更新

候选 Go 和 Node 使用独立私有端点，先完成编译、插件启动、Bridge 握手和清单身份检查，再激活私有 HTTP。代次指针提交与入口切换均有失败恢复：入口只接受 loopback 认证控制请求，并对目标实际 readiness 的四项业务身份对账后原子切换。新请求走新目标，旧在途请求继续访问原 Go/Node/Bridge。旧 Go 排空后再关闭旧 Node。

如果切换确认丢失，先恢复旧目标，再排空候选，避免入口仍指向正在退出的候选进程。失败构建或候选不就绪时继续旧代。回滚使用同样的候选检查与切换流程，完整恢复对应代码产物，不重放在途 Bridge 调用。

若旧目标恢复也无法确认，保留仍可能承接流量的候选 Go/Node；磁盘指针回退不代表流量已回退。Supervisor 先收敛入口到健康的当前代，再按 Go→Node 顺序清理留存候选；未确认时阻止新的监听构建，避免重复准备候选。入口或当前 Go 进程同时退出时先恢复它们，再确认目标和清理；正常停止会有界释放全部留存进程。

Node-only 更新不替换入口或 Go Gateway，只替换 Node 并重新对账。首次启动和后续发布只确认冻结候选实际使用的输入；更新期间到达、但尚未编译的 Node 编辑保持待处理，不能被旧代排空后的实时指纹刷新吞掉。编译输出布局仍随候选更新，Go-only 不确认没有编译的新 Node 输入。

## 同代次故障恢复

Supervisor 按 Node、Go Gateway、公开入口的依赖顺序探测健康。明确退出的进程立即恢复；仍存活的进程须连续三次探测失败且首末失败至少间隔五秒，才会被替换。Node 不健康时不会把依赖它的 Gateway 或入口探测失败重复记成独立故障。单次探测成功会清除该组件的连续失败窗口。

Node 恢复从当前不可变代次启动候选，只向当前 Gateway 提交该候选的 endpoint 和 token。只有这次具体 reload 返回成功确认后，Supervisor 才更新活动 Node 并排空旧 Node。确认丢失时保留候选和原请求，在 1、2、4、8、16、30 秒封顶的退避后重提；相同的代次身份本身不用于推断 Gateway 已选中哪个 Node。恢复期间 watch 发布与 rollback 等待收敛，源文件变化仍保持待处理。

Gateway 故障使用同代次候选；存活但持续不健康时，候选 Node 连接候选 Gateway 的 Bridge，不提前改动仍服务中的旧 Node。候选健康后，公开入口提交并确认具体新后端，再按旧 Gateway、旧 Node 顺序排空。入口探测失败时先重提当前具体目标；控制请求连续失败后才有界重启入口。一次恢复的启动和控制操作最多 20 秒，额外保留最多 10 秒清理预算；单个子进程的停止尝试最多 3 秒。Gateway 验证进程报告 startup 后的退出等待最多 5 秒，不会无限阻塞。预算到期时，未确认且可能接流的候选保留为 pending，后续恢复显式重提同一目标。

## 连接与来源

入口使用标准 HTTP/1.1 反向代理转发，保留 Host、编码路径、响应流和 Upgrade；Go 请求增加一跳，Go 到 Node 的原生机制不变。HTTPS/TLS 终止及 HTTP/2、HTTP/3 由前置代理承担。每个请求/升级连接捕获一次目标，SSE/WebSocket 不跨进程搬迁。普通请求与旧连接最多按有界关闭预算排空，长连接到期后断开，客户端/业务负责重连和状态恢复。

私有 Go Runtime 拒绝没有入口凭证的请求；入口移除客户端的 x-polyroute-*，注入独立凭证、经校验的来源地址与 scheme，Runtime 验证后才恢复 RemoteAddr。公网不能访问私有控制/就绪路径。入口控制、Runtime 入口、应用控制、Node 代理、业务 Bridge 凭证彼此独立，不进入代次文件或日志。

### 前置 HTTPS 代理

应用配置 `ingress: { trustedProxies: ['127.0.0.1/32', '::1/128'] }` 接受这些直接 TCP peer 的转发身份；也支持 IPv4/IPv6 主机和规范 CIDR。默认空名单，绝不默认为本机或内网可信。CIDR 不能含主机位，不支持域名、scope ID 或 `*`。

受信代理必须覆盖写入**一个** `X-Forwarded-For` IP literal 和**一个**小写 `X-Forwarded-Proto: http` 或 `https`；缺失、多值、逗号链、IP 带端口、非法 IP 或未知 scheme 返回 400。未受信 peer 的转发头一律忽略，使用直接连接的地址和 HTTP scheme。多级代理应由最后一跳先验证并规范化，不能直接传入未知 XFF 链。

Nginx 在 `http` 上下文设置 map，location 继承上游 TLS listener：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    # 此处配置部署自己的 HTTPS listener 与证书。
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

SSE 需要关闭代理 buffering，读取超时按业务调整；WebSocket 需要 HTTP/1.1 Upgrade 转发。上面不含完整的 TLS/H2/H3 listen 配置，具体语法由前置代理版本决定。网络访问控制应防止公网绕过代理直连应用。

可信 scheme/IP 经认证私有元数据传给 Gateway。Go `RemoteAddr` 在受信代理场景为 `clientIP:0`（IPv6 使用方括号），单值 XFF/XFP 已净化；Fastify `request.ip` / `request.protocol` 获得同一来源。进程间连接依然是 HTTP，Go `r.TLS` 不会伪造为 TLS。

名单属于启动部署策略：Node/Go 更新、业务 rollback 和入口故障恢复都沿用启动时的值。`dev` 修改名单只发出去重的重启提示，不发布新 generation；重启应用才应用新值。根目录 `polyroute.config.*` 不进入业务 Node 快照，业务构建摘要使用已解析且排除 ingress 的配置；需要运行时共享的应用设置应放在独立模块。嵌入到现有 Fastify 时仍由宿主的 `trustProxy` 负责。

启动状态保留 gatewayPid（私有 Go 应用进程）与 nodePid，并新增 ingressPid（公开入口）。Go 更新应改变 gatewayPid 而保留 ingressPid/公开地址；Node-only 两个 Go PID 均保持。

## 保证边界

持续服务针对同一入口实现下的正常应用 Go 更新/回滚。入口本身崩溃后由 Supervisor 恢复，但恢复期间可以中断；入口二进制实现升级需要应用重启。`0.1.0-preview.1` 旧架构的代次可启动与回滚，跨旧架构切换仍可能短暂中断公开端口。WebSocket 内存迁移、数据库回滚、忽略取消的业务计算和操作系统故障不在该保证中。

入口二进制与身份写入独立代次元数据，Core 计算 generation identity 时覆盖该身份。Go handlers 始终静态编译到应用 Gateway，不加载动态 Go package。

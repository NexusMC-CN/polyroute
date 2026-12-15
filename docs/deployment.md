# 部署指南

适用版本：`0.3.0`。[文档目录](index.md) · [快速开始](quickstart.md) · [升级指南](upgrade.md)。

`0.3.0` 本轮整理版本与文档，不执行部署、测试或 npm 发布。下文描述现有实现的部署方式；版本号变化不增加跨平台验收或服务可用性保证。

## 准备应用目录

部署环境需要 Node.js 24+、Go 1.26+、应用锁文件和已安装依赖。Go Gateway 包含编译的应用代码；启用 [cgo](cgo.md) 时还需要目标平台工具链和运行期系统库。Node 原生扩展、Wasm 和生成客户端按应用本身的安装流程准备，详见[依赖指南](dependencies.md)。

从应用根目录执行以下命令，而不是从 PolyRoute 仓库根目录执行：

```sh
pnpm install --frozen-lockfile
# 在此完成应用自身需要的生成步骤和数据库迁移。
pnpm exec polyroute build
pnpm exec polyroute start --host 127.0.0.1 --port 3000
```

以上命令以应用已存在并提交自己的锁文件、相应框架版本已经可安装为前提。尚未发布 `0.3.0` 时先采用[源码示例](quickstart.md#从源码运行三语言示例)，不把版本元数据调整当成 registry 已有发行包。`start` 在没有构建时会尝试构建；需要受控启动时，先在部署阶段显式执行 `build`。

保留应用实际目录与 `node_modules` 的相对布局。`.polyroute/builds/<generationId>/` 是不可变代码产物，`.polyroute/current.json` 是当前与上一代指针；不手工编辑已发布代次，不把它们和私有运行凭证提交到仓库。应用根目录 `polyroute.config.*` 不进入业务 Node 快照。

日志、上传文件和 SQLite 等可变数据应排除出快照，并通过应用根目录或外部存储访问：

```ts
export default {
  host: '127.0.0.1',
  port: 3000,
  nodeSnapshot: { exclude: ['data', 'uploads', 'logs', '**/*.log'] },
}
```

代次不会冻结或回滚 `node_modules`、数据库、系统动态库和外部状态。不能把其他操作系统或架构构建的产物直接视为可运行的部署包。

## HTTPS 与真实来源

PolyRoute `0.3.0` 的直接公开入口仍为 HTTP/1.1。由 Nginx、Caddy 等部署侧代理终止 HTTPS，代理再通过 HTTP/1.1 转发给 PolyRoute；外部 HTTP/2、HTTP/3 和证书生命周期由该代理承担。原生 TLS listener、证书加载字段和证书热轮换未实现。

如果代理从本机回环地址连接 PolyRoute，应用可显式配置：

```ts
export default {
  host: '127.0.0.1',
  port: 3000,
  ingress: { trustedProxies: ['127.0.0.1/32', '::1/128'] },
}
```

名单应匹配代理实际使用的直接 TCP peer 地址；容器或远程代理需按实际拓扑设置。默认空名单，不自动信任本机或内网。最后一跳必须覆盖写入单个 `X-Forwarded-For` IP 和单个 `X-Forwarded-Proto: http` 或 `https`，不能追加不可信客户端提供的整条转发链。完整规则、Nginx 片段及 Go/Fastify 来源映射见[运行代次与可信代理](runtime.md#前置-https-代理)。

只允许前置代理连接该 HTTP listener，防止外部客户端绕过 HTTPS 入口。代理转发 WebSocket 时保留 Upgrade/Connection，SSE 关闭 buffering 并按业务设置超时；详见[公开流式路由](streaming.md)。

## 进程、就绪与停止

由部署侧进程管理器托管 `polyroute start`，工作目录保持为应用根目录，诊断写入 stderr。stdout 的 JSON 状态包含实际公开地址、`gatewayPid`、`nodePid`、`ingressPid` 和代次身份；不要仅凭某个 PID 存在就宣布业务已就绪。

通过 PolyRoute listener 的 `/livez` 与 `/readyz` 观察存活和运行时就绪；外部依赖的业务健康条件仍由应用负责。停止时向 CLI 发送正常终止信号，Supervisor 停止调度并按有界预算清理入口、Go 和 Node。操作截止、候选保留与恢复顺序见[运行指南](runtime.md)。

## 更新、维护与回退

`dev` 用于监听业务输入变化；`start` 运行已选构建，不因改源码自动重建。Node-only 更新复用 Go；同一入口实现下的健康 Go 候选切换后，新请求进入新代，旧请求与流仍绑定旧后端，排空到期可能断开。

入口二进制、框架发行版本或部署策略变化按应用重启安排维护。可信代理名单只在启动时读取，业务热更新、rollback 或入口故障恢复不会应用新的名单。现有 Supervisor 恢复子进程，不提供 Supervisor 自身的强杀接管、多实例 HA 或无感长连接迁移。

业务代次回退在应用目录执行：

```sh
pnpm exec polyroute rollback
# 或指定已保留的代次：
pnpm exec polyroute rollback <generationId>
```

框架版本升级或依赖替换后的回退不能只依赖该命令。先保留旧应用、锁文件、依赖、框架工具与构建产物，再按[升级指南](upgrade.md)安排完整恢复。

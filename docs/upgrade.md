# 升级到 0.3.0

[文档目录](index.md) · [版本说明](releases/0.3.0.md) · [部署指南](deployment.md)。

`0.3.0` 以现有 `0.2.0-preview.1` 实现为基础，统一发行编号与当前文档，不在本次换版中修改运行时行为。本轮未发布 npm、未创建发行 tag，也未运行测试、构建、类型或安装验证。

## 保持十包一致

只直接依赖 `@nexusmc-cn/polyroute` 的应用，在对应版本实际发布后更新该入口包：

```sh
pnpm add --save-exact @nexusmc-cn/polyroute@0.3.0
```

直接依赖 `@nexusmc-cn/polyroute-*` 子包的应用，也把自己显式声明的这些包统一为 `0.3.0`。CLI、Node Runtime、Go 模板、Core 和 ReScript bindings 不混用不同发行版本；不要求为了升级而额外安装全部内部包。更新并提交应用锁文件，保留原有业务依赖的安装和生成步骤。

从源码维护 PolyRoute 时，在目标检出安装冻结锁文件并重新构建框架；不要混用旧 `dist` 与新版本 `package.json`。仓库开发命令见 [README](../README.md#开发文档)。

## 预留维护与回退

框架换版与入口实现升级按应用重启安排，不能套用 Node-only 业务热更新的持续监听保证。升级前保留旧发行工具、应用源码、配置、锁文件、依赖安装结果和不可变代次。系统动态库、数据库及其他外部状态由部署流程另行保存和恢复。

安装新版本后，用同版本 CLI 重新构建并检查目标环境的就绪和业务结果，再将部署流量切到新实例。本文仅给出升级流程，本次整理没有执行这些操作。`polyroute rollback` 只回退可用的代码代次，不撤销框架包、npm 依赖或数据库变更；跨框架版本回退应恢复匹配的旧部署。

旧 `0.1.0-preview.1` 架构的代次仍有原来的启动与回滚兼容边界；从旧入口架构切换时，公开端口可能短暂中断。已建立的 SSE/WebSocket 和 Bridge 调用不会迁移到新进程或自动重放，客户端与业务需自行恢复状态。

## 应用配置与接口

- `0.2.0-preview.1` 的文件路由、Go 注册、Fastify 插件和 Bridge 配置在本次版本整理中不改变。
- 仍使用 HTTP Bridge v1 的项目，按 [Bridge 迁移](bridge.md#从-http-bridge-v1-迁移)把 `gateway.bridge.routes` 和 `bridge.request(...)` 改为私有 operation 与 JSON/bytes API；不提供 HTTP 回退。
- 受管理 Bridge v3 才提供 stream 与 Go→Node 回调；独立 `createGoBridgeClient` 保留 v2 unary。IPC 的 v2/v3 不随发行版本改名为 `0.3`。
- ReScript 使用 `0.3.0` 包内的 `PolyRoute.res` 与 `PolyRouteGo.res`；无 namespace、单一 in-source esmodule 输出等当前约束仍有效。
- 已有 Go module 不由升级自动补依赖或改写。Windows Bridge 依赖、workspace/vendor 和 cgo 事项分别见[依赖指南](dependencies.md)与 [cgo](cgo.md)。
- 可信代理名单属于启动策略；更新 `ingress.trustedProxies` 后重启应用。公网直接入口仍为 HTTP/1.1。

## TLS 后续工作

本次采用 `0.3.0` 不表示已交付原生 TLS。当前继续使用[前置 HTTPS 代理](deployment.md#https-与真实来源)，不新增或使用尚未实现的 `certFile`、`keyFile` 等字段。TLS 首波的配置、维护窗口、证书生命周期和验收范围另行确定。

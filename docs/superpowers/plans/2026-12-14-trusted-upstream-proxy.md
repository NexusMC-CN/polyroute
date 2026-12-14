# 可信上游代理接入实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** PolyRoute 保持 HTTP/1.1 公网入口，同时安全接收显式信任的 Nginx/Caddy 等 TLS 终止代理提供的真实 scheme 与客户端 IP。

**架构：** Ingress 以直接 peer 地址匹配 allowlist，只从已授权代理接受单一 XFF IP 和 http/https XFP。它将归一化值置入带 token 的 Gateway 私有边界；Gateway 清理用户转发头、恢复 Go `RemoteAddr`，再向 Node 写入可信 forwarding header。默认没有可信代理。

**技术栈：** TypeScript config/runtime、Go 1.26 `net/netip`、HTTP reverse proxy、Vitest 真实 Gateway/Ingress 测试、外部 Nginx 示例。

**已批准规格：** `docs/superpowers/specs/2026-12-14-trusted-upstream-proxy-design.md`（2026-12-14 用户确认默认拒绝转发头并配置可信 CIDR）。

---

## 文件职责与全局约束

- `packages/cli/src/config/index.ts`：输入形状、缺省空 allowlist 和类型安全。
- `packages/cli/src/runtime/ingress.ts`、`packages/cli/src/runtime/supervisor.ts`：只把可信 allowlist 交给 Ingress；诊断不泄漏凭证。
- `packages/go/templates/ingress/main.go`：解析 allowlist、识别直接 proxy peer、严格验证单个 client IP 与 scheme，并生成私有 metadata。
- `packages/go/templates/gateway/ingress.go`：认证私有 metadata，清理所有公网转发头，恢复真实 peer 与可信 request context。
- `packages/go/templates/gateway/main.go`：Go route 看到干净的 XFF/XFP；Node proxy 按 context 设置可信 proto/client IP。
- `packages/cli/src/build/app.ts`、`packages/cli/src/runtime/application.ts`：信任策略属于 Ingress 部署配置，不触发 Node/Go build；watch 变化只给出一次重启诊断。
- `README.md`、`docs/runtime.md`：HTTP 默认、Nginx 前置代理配置、WebSocket/SSE 和 trust-proxy 边界。

不增加 TLS、HTTP/2、HTTP/3、QUIC 依赖或 listener；不接收未列入 allowlist 的转发身份；不伪造 `r.TLS`；不修改应用 go.mod/workspace。新行为严格按本计划先 RED 再 GREEN。

## 任务 1：配置形状、allowlist 验证和 Ingress 参数

**文件：** 修改 `packages/cli/src/config/index.ts`、`packages/cli/src/runtime/ingress.ts`、`packages/cli/src/runtime/supervisor.ts`；测试 `packages/cli/test/config/index.test.ts` 和 `packages/cli/test/runtime/ingress.test.ts`。

- [ ] 先添加配置失败测试：缺省 `ingress.trustedProxies` 等于 `[]`；对象/非数组/非字符串项被拒；接受 `127.0.0.1`、`127.0.0.0/8`、`::1`、`2001:db8::/32` 字符串。

```ts
expect((await readConfig(root)).ingress.trustedProxies).toEqual([])
await writeConfig({ ingress: { trustedProxies: ['127.0.0.1/32', '::1/128'] } })
expect((await readConfig(root)).ingress.trustedProxies).toEqual(['127.0.0.1/32', '::1/128'])
await writeConfig({ ingress: { trustedProxies: ['*'] } })
await expect(readConfig(root)).rejects.toThrow(/trustedProxies/i)
```

- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts packages/cli/test/config/index.test.ts`，确认新增测试在旧 `Required<PolyRouteConfig>` 上失败。
- [ ] 增加 `IngressOptions` 及空数组缺省；解析每个地址/CIDR 的语法与 prefix 位数，拒绝 host bits 含糊/非法 scope ID/空项/`*`。验证只接受 IPv4/IPv6，不执行 DNS lookup。
- [ ] 将规范化 allowlist JSON 作为 Ingress startup-only 配置传给子进程；Supervisor 保存启动策略，故障重启仍传递同一份值，没有 trust 配置时不添加受信默认值。
- [ ] 增加 Supervisor/launchIngress 测试，证明精确 allowlist 被传递、空列表仍为空，启动失败不会更改 Gateway/Node 目标；不把 token 输出在 spawn 参数断言或诊断中。
- [ ] 运行配置与 Ingress launch 定向测试、`pnpm build`、`pnpm check:structure`，检查并提交本任务。

## 任务 2：Ingress 只接受来自可信直接 peer 的规范 metadata

**文件：** 修改 `packages/go/templates/ingress/main.go`、`packages/cli/src/runtime/ingress.ts`；测试扩展 `packages/go/test/gateway/ingress.test.ts` 并按需要增加 `packages/go/test/gateway/trustedproxy.integration.test.ts`。

- [ ] 使用生成的真实 Ingress 和真实 loopback Gateway fixture 写 RED：默认无信任时伪造 XFF/XFP 被忽略，Ingress 以实际连接 peer 与 http 私有标记转发。

```ts
const direct = await requestThroughIngress({ headers: {
  'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https',
} })
expect(await direct.json()).toMatchObject({ remote: '127.0.0.1', proto: 'http' })
```

- [ ] 配置 `127.0.0.1/32` 后，真实 peer 发一个合法 XFF IP + 单个 XFP https，断言后端拿到该 IP 与 https。
- [ ] 添加坏输入用例：trusted peer 缺 XFF/XFP、多值/逗号链、invalid IP、proto 为 `HTTPS`/`ftp`/带空白，均 400 且不请求 Gateway；无 trust peer 的同一恶意输入应忽略而非 400。
- [ ] 使用 `net/netip.ParseAddrPort`/`ParsePrefix` 校验 peer 与 allowlist；trusted peer 下严格检查各 header 恰好一个值。所有分支先 `stripPrivate`，之后才设置独立 ingress token、remote、proto。
- [ ] 仅编译和启动入口自身，不修改用户 Go module；运行 Go ingress 定向集成测试确认 RED→GREEN。
- [ ] 运行 `pnpm exec vitest run --config vitest.config.ts --maxWorkers=1 packages/go/test/gateway/ingress.test.ts packages/go/test/gateway/trustedproxy.integration.test.ts`、`pnpm build`、结构检查并提交。

## 任务 3：Gateway 恢复可信 scheme 与 client IP

**文件：** 修改 `packages/go/templates/gateway/ingress.go`、`packages/go/templates/gateway/main.go`；测试 `packages/go/test/gateway/middleware.integration.test.ts`、`packages/go/test/gateway/proxy.test.ts`，可新增 trusted-proxy integration case。

- [ ] 先给被 token 保护的 loopback Runtime 请求加合法 private scheme/client pair 用例，断言 Go route 能读到 `RemoteAddr` 与单值标准 XFF/XFP；直接公网请求带伪造 private fields 必须无效。

```go
if got := r.RemoteAddr; got != "198.51.100.7:0" { /* assertion in generated handler fixture */ }
if got := r.Header.Get("X-Forwarded-Proto"); got != "https" { /* assert */ }
```

- [ ] 给非法私有 scheme、非法 IP、missing token、public direct spoof 和 duplicate client forwarding values 加失败断言。
- [ ] 认证成功后清理所有 `Forwarded` / `X-Forwarded-*` / `x-polyroute-*` 入站字段，再设置唯一 XFF/XFP；将 public scheme 放在 Gateway 请求 context，不写入 `Request.TLS`。
- [ ] `proxyNode` 在标准 `SetXForwarded()` 后，以可信 context scheme 覆盖 Proto 并使用已恢复 remote；Go handlers 与 Node 都收到相同已净化来源信息。
- [ ] 用真实 Gateway+Node fixture 核实 Fastify `request.ip` / `request.protocol` 是 external client/https；没有 ingress token 时采用直接连接语义，绝不信任用户 forwarding header。
- [ ] 定向执行对应 middleware/proxy 集成测试和结构/build 检查，提交本任务。

## 任务 4：allowlist 改动不发布 Node/Go generation

**文件：** 修改 `packages/cli/src/build/app.ts`、`packages/cli/src/runtime/application.ts`；测试扩展 `packages/cli/test/build/inputs.test.ts`、`packages/cli/test/runtime/application.test.ts`。

- [ ] 新增真实/受控 watch 测试：启动后只改 `trustedProxies`；400ms tick 不调用 build/publish，不变化 generation/Gateway/Node/Ingress PID，并发出一次去重的“restart application”诊断。
- [ ] allowlist 改回原值不重复诊断；重启应用后通过真实 HTTP 请求验证新策略生效，不为此增加公开状态字段。
- [ ] 在 `buildInputFingerprints()` 中计算与业务构建输入分离的 ingress config identity；Node fingerprint 使用排除 ingress 的规范配置，并同时处理项目扫描、显式配置文件列表、configDigest 与 Node snapshot 对原始配置字节的引用。根目录 `polyroute.config.*` 属于 CLI 部署输入，排除出业务快照，业务配置摘要来自已解析的构建相关配置；不能只跳过摘要却仍将可变原始文件存入相同 artifact 身份。业务应从独立应用模块导入运行时配置。
- [ ] 用 JSON、TS、JS、MJS 配置测试验证 ingress-only 修改保持 Node/Gateway 输入身份；构建相关字段仍改变相应身份，快照内容与 artifact 摘要一致。
- [ ] 记录 active ingress 的启动配置摘要，只有当前运行的信任值和配置文件不同才提示 restart；故障恢复、Node/Go 更新不重载/丢失该值。
- [ ] 运行 build input、application 定向测试及 `pnpm build`/`pnpm check:structure`，提交本任务。

## 任务 5：部署说明与最终验证

**文件：** 更新 `README.md`、`docs/runtime.md`、`docs/streaming.md`、必要的当前验证文档。

- [ ] 文档写明 PolyRoute 直接入口是 HTTP/1.1；Nginx/Caddy 终止 TLS 并可承担外部 H2/H3。给出 Nginx 覆盖 Host/XFF/XFP 和 WebSocket Upgrade 的片段，说明 trustedProxies CIDR 需精确配置。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
```

该 map 放在 Nginx `http` 上下文；location 内设置 `proxy_http_version 1.1`、Upgrade、Connection、Host、`X-Forwarded-For $remote_addr` 与 `X-Forwarded-Proto $scheme`。

- [ ] SSE 示例注明外部代理关闭 buffering 并配置合适读超时；项目本身不承诺对外 H2/H3。
- [ ] 写清单跳规范：最后一跳受信 proxy 必须覆盖为单个 XFF IP 和单个 XFP `http|https`，不得追加客户端自带链。PolyRoute 不伪造 Go `r.TLS`。
- [ ] 使用 verification-before-completion 逐项跑 `pnpm check:structure`、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm verify:packages`、`pnpm verify:install` 与 `git diff --check`；保存实际输出。
- [ ] 独立规格与质量审查 proxy feature；修复阻塞发现并执行对应定向复审。

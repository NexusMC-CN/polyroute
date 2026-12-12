# Go Bridge 阶段 B：生产协议与客户端设计

**状态：** 阶段 B 的内部模块已实现，见[实现与验证结果](2026-12-12-go-bridge-ipc-production-results.md)；生产运行时尚未迁移，正式切换按[阶段 C 计划](../plans/2026-12-12-go-bridge-ipc-runtime-migration.md)进行。阶段 A 的实测数据和审查结果见[PoC 结果](2026-12-12-go-bridge-ipc-poc-results.md)。

## 边界与用户体验

TS、ReScript 与 Fastify 插件共用一个 Node 客户端；默认传普通 JSON，需要 Protobuf 等格式时传 Uint8Array。应用的 npm 包和 Go 库各自编解码；Bridge 不识别 schema，也不增加 codec、GraphQL 或插件注册系统。

```ts
const quote = await app.polyrouteGo.callJson('pricing.quote', { quantity: 2 })
const encoded = QuoteRequest.encode(request).finish()
const returned = await app.polyrouteGo.callBytes('pricing.protobuf', encoded)
const result = QuoteResponse.decode(returned)
```

这描述阶段 C 接入后的目标 API。阶段 B 只实现可独立测试的协议、Node 客户端和 Go 模板模块，不切换既有启动、构建注册和运行时 facade。现有十个包名保持不变。公开 Go 路由仍使用 net/http；Bridge 业务 operation 是独立的编译注册项。

业务传输只使用 Windows 本机 Named Pipe 或 Linux/macOS UDS。Gateway 公网路由代理、Fastify HTTP 能力与 CLI 控制监听器不属于本次去 HTTP 范围；控制通道继续保持 loopback-only 和独立随机 token。

## 协议版本与身份

沿用经过固定向量验证的 24 字节、big-endian v2 帧：PR magic(2)、version(1)、kind(1)、mode(1)、reserved(3)、requestId(8)、metadataLength(4)、payloadLength(4)。reserved 必须全零，metadata 最多 4096 字节，payload 最多 1048576 字节。非法头、未知 kind/mode、截断 EOF、身份不匹配均关闭连接，不扫描下一个 magic。

| kind | 值 | 约束 |
| --- | --- | --- |
| HELLO / ACK | 1 / 2 | ID=0、mode=JSON、payload 为空；每连接只握手一次 |
| REQUEST | 3 | ID 从 1 单调增加；metadata 只含 operation、timeoutMs |
| RESPONSE | 4 | 同 ID/mode；metadata 必须为 {} |
| ERROR | 5 | 同 ID/mode；metadata 为 kind、code、message；payload 为空 |
| CANCEL | 6 | 引用已经发送的 ID；mode=JSON、无 metadata/payload |

HELLO 为 `{token,gatewayArtifactId,clientNonce}`，ACK 为 `{gatewayArtifactId,clientNonce,sessionId}`。nonce/session 使用独立的 128 位随机值。token 是 CLI 为实例创建的随机秘密，独立于 Node proxy/control token，禁止写入产物或日志。连接对象验证本机 endpoint，绝不接受 URL/TCP fallback。

身份绑定 Gateway artifact 和实例 session，不绑定 generationId：Node-only 更新会更换 generation，但必须复用 Go。新的 Gateway 实例创建新 endpoint/session/token；旧实例结果不能进入新连接的请求表。ID 使用 uint64，Node 使用 BigInt；耗尽时终结连接，不复用。

operation 格式为 `[a-z][a-z0-9]*(?:[._][a-z0-9]+)*`，长度 1–128。未知 operation、模式不匹配返回 input；不动态加载 Go 包。Go 处理器签名为 `func(context.Context, []byte) ([]byte, error)`，注册模式为 JSON 或 bytes；JSON 适配器校验原始 JSON。

## 三种容量分开计数

PoC 把 Promise pending、写预算和请求状态放在一起。生产客户端将它们分开：

1. **等待队列：** 最多 256 个调用，FIFO；等待时间属于调用截止时间。
2. **wire 在途：** 每连接最多 64 个已经发送且尚未收到终结响应的请求。调用方取消或超时不立即退还该信用。
3. **payload 信用与 writer：** 等待和已发送请求共同预留最多 8 MiB，按实际编码字节加固定有界元数据成本收费。queued 取消可归还；sent 请求直到终结响应或连接关闭才归还，不能因本机写回调或调用方取消提前复用。writer 另有 8 MiB 输出预算，其成本只能释放一次。实际输入内存可在写完后更早回收，信用仍保守持有。

在途上限与队列上限各自生效，超过任一上限返回 overload。已经发送的请求占用 wire 信用，直到 RESPONSE/ERROR 或连接关闭；忽略 context 的 Go 业务不能因 Node 提前结束 Promise 获得新执行槽。CANCEL 是协作式通知，绝不撤销已发生的副作用。

bytes 在 callBytes 返回 Promise 之前快照调用时的真实视图范围。使用内建 typed-array 内存复制，不调用输入的迭代器、slice、species 或自定义 getter；拒绝 Proxy、SharedArrayBuffer、已分离或不稳定的 backing storage。快照前按内建 byteLength 预留容量，失败归还；返回值拥有独立存储。没有零复制承诺。

JSON 在入队前同步执行有界 plain-data 校验并编码；不保留可被调用方修改的原对象。拒绝循环、getter、Proxy、toJSON、稀疏数组、undefined、BigInt、非有限值和非安全整数；深度最多 128、节点最多 100000、payload 上限不变。小数遵循 JS number；不声称能恢复在 JSON.parse 前已经损失的精度。接近内存上限时先用保守预算拒绝，避免过载期间重复分配大字符串。

Go JSON 输入和业务输出也校验相同的值域、深度和节点限制；非法输入返回 input，非法业务结果返回 business/RESULT，不能让一次业务结果损坏其他调用的连接。接收方的 1 MiB payload 限制按实际 wire 字节计算，域检查不通过重新编码后的长度拒绝原本合法的安全数值数组。

每连接 Go 请求表最多 64，进程总请求最多 128，业务执行最多 64，连接最多 8（包括未认证连接）。不为拒绝的请求启动 goroutine。执行信用在 handler 真正退出时释放。响应 writer 只有一个，预算最多 8 MiB；保留 handler 输出、当前编码帧和排队帧会有额外有界内存，不能把该预算宣传为整个进程内存上限。

## 状态、取消与错误

调用状态为 queued → sent → terminal；取消可从 queued/sent 终结调用方 Promise。queued 取消删除队列项且不发送 CANCEL；sent 取消保留轻量 wire 状态，只发送一次 CANCEL。迟到终结响应只释放信用，不二次完成 Promise。已终结的 ID 或不属于该 session 的响应不能完成其他调用。未发送请求的响应属于协议损坏。

客户端超时默认 5 秒、最大 30 秒，覆盖校验、编码、排队、写入和等待。REQUEST 只携带发送时的剩余预算，Go 从本机计时创建 context。若编码后已经超时，直接结束，不发送。握手预算 2 秒；writer 停滞预算 2 秒；一帧从首字节开始有固定 2 秒完成预算，空闲连接本身不过期。Node 和 Go 都覆盖半帧慢速输入，分片到达不延长总预算。

ERROR kind 仅为 input/business/timeout/cancelled/overload，code/message 限长，不回传堆栈、token 或任意内部错误。客户端本地额外区分 protocol/unavailable。一次业务错误不关闭连接；损坏帧、非法状态或读写失败使所有在途调用明确失败。close 幂等，清除定时器、监听器、等待项和 writer。无自动重放、无 exactly-once 承诺。

## 平台与应用模块

Windows 使用固定版本 go-winio、byte-mode、本机连接限制、当前用户显式 ACL、随机实例名和排他创建；Unix 使用短私有目录 0700、socket 0600，不先删除任意用户路径。端点不进入不可变 generation，也不把用户 Route ID 拼入 Go import path。

阶段 A 的 readonly/workspace/vendor 验证仅覆盖显式声明依赖的独立应用。生产生成器在阶段 C 做预检：已有应用缺少所需模块时给出准确诊断和用户执行的安装指令，不改 go.mod/go.work；新建项目模板可显式声明固定依赖。Go internal、build constraints、embed 和完整包映射保证保持原有验收。

当前 Windows 候选 go-winio v0.6.4 要求 Go 1.26.0；PoC 的应用模块显式使用该版本，并在 Go 1.26.3 构建。不得由此推断更低 go directive 的已有应用兼容。生产准入必须核对应用 go directive、工具链及依赖图；不兼容时诊断阻止发布，不通过自动升级模块来绕开约束。

## 迁移与发布

阶段 B 新增 v2 契约及内部模块，现有 v1 startup parser 和 request API 继续服务。阶段 C 将生成器、CLI、Node 启动、健康检查、重连与 rollback 一次性接入，再公开 JSON/bytes API。旧的 HTTP-shaped `request({method,path,json})` 不能无损映射成 operation；预览版迁移明确列出配置和调用改法，不保留隐藏 HTTP 端口或静默降级。

阶段 C 必须分别验证：新 Node 连接旧 Gateway；新旧 Node session 并存；Go 更新失败后旧 executable/Node/generation 仍可恢复；同 artifact 崩溃后的新实例重新握手；rollback 回到正确实例。完整发布前不能因为 standalone PoC 通过就宣称上述保证已经通过。

GraphQL 验收留在阶段 D：真实 Fastify Mercurius query/mutation resolver 调用同一客户端，应用 loader/批量 operation 处理 N+1。Protobuf 由真实 npm/Go 库编码和解码，涵盖 int64、bytes、嵌套/重复字段和畸形输入。流、订阅、反向调用、连接池、shared memory 和 codec registry 均不属于本协议。

## 进入运行时迁移的门槛

固定向量跨语言一致；半包/合帧/坏帧/慢读写有界；等待与取消不泄漏容量；取消风暴后实际执行和 wire 数量仍有界；字节输入不执行自定义迭代器；真实临时应用 readonly 构建及两端业务互操作通过。阶段 B 的 Windows 实测与 Unix 交叉编译分别记录；Linux/macOS 的运行验收在具备实际平台后完成，不能用编译替代。

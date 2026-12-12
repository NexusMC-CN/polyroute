# Go 数据桥与 Fastify 原生扩展范围规格

**日期：** 2026-12-11。

**状态：** 用户已确认两个工作方向，并明确 Node 侧仅支持 Fastify Web 框架。Go 数据桥与插件路由自动发现均已于 2026-12-12 实现并完成本地验收。实际支持的规则、版本、测试和评审记录见 docs/progress.md、两份 2026-12-12 执行计划及兼容性结果记录；未验证的其他规则不由此推断为支持。

## 1. 已确认范围

- 给 TypeScript、ReScript 和运行在 Node 中的应用扩展提供一个显式的 Go 数据交换入口。
- 保留完整 Node 环境，使用原生 Fastify 插件、普通 npm 后端库和本地项目扩展。
- Node 侧唯一受支持的 Web 框架为 Fastify；不修改或维护 Fastify fork，不实现替代 Fastify 的 hooks、request/reply 或插件生命周期。
- Express、Koa 等其他 Web 框架及其适配层不属于平台支持范围；不新增多框架挂载、独立 Web 应用托管或任意 upstream 代理能力。
- 本阶段先完成上述两项的行为与兼容性验收，性能优化另行安排。

## 2. Go 数据桥

### 调用与传输

第一版采用 Node 发起、Go 返回结果的异步请求与响应模式。TypeScript、ReScript 和本地 Node 扩展共用一套客户端；ReScript 提供对应绑定，不维护独立传输实现。Go 主动推送、订阅、跨语言回调、共享内存及任意动态函数调用不纳入第一版。

底层采用受保护的 loopback HTTP。Go 业务代码继续使用普通函数，通过显式注册的标准 net/http handler 暴露到私有入口；无需同时创建一条公网 API。桥接客户端保留标准 HTTP 请求与响应语义，第一版应用数据使用 JSON，不新增跨语言对象系统或通用 RPC DSL。

与直接使用本机 HTTP 相比，stdio 需要额外的消息分帧与复用协议，gRPC 需要额外的协议与生成链。第一版选择本机 HTTP，后续变化必须由具体需求和测量支撑。

### 数据与错误契约

- 每个入口显式约定相对路径、方法、输入和输出；仅公开已注册接口。
- 输入必须进行运行时校验，不能仅依赖 TypeScript 类型或 ReScript 绑定。
- 超出 JavaScript 安全整数范围的整数以十进制字符串交换；日期时间使用带时区的 RFC 3339 字符串，二进制和流不放入第一版 JSON 契约。
- 明确区分业务错误、输入错误、超时、取消和 Go 不可用；Node 客户端保留可判断的错误类别，不把传输失败包装成成功数据。
- 支持并发调用、请求关联、请求大小限制和 deadline。客户端取消必须终止传输并传递给 Go request context，Go handler 按 net/http 契约配合取消。

### 隔离与代次

- 私有监听入口只绑定 loopback，使用随机业务桥凭证，与控制通道凭证和 Node 代理凭证分离。
- 私有接口不进入公网路由表，不通过公网 URL、代理回退或管理 reload 接口调用。
- CLI 为 Node Runtime 提供匹配的 endpoint 和凭证；客户端由对应 Runtime 创建，避免跨应用或跨代次共享可变的全局 endpoint。
- 桥接兼容性检查绑定实际 Gateway artifact 与协议契约，不要求 Node 和 Go 的 generationId 相同；Node-only 更新必须继续复用兼容的 Go Gateway。
- 桥接口、其 Go 依赖和生成代码参与 gatewayArtifactId。goRegistryId 继续只表示 Go 公网路由 registry，不混入业务桥身份。
- 更新与回滚沿用候选构建、检查、发布及失败恢复流程；Go 更新仍允许既有契约中的短暂公网端口中断。

## 3. Fastify 原生扩展

### 接入类别

| 类别 | 接入方式 |
| --- | --- |
| 普通 npm 后端库 | 在真实 Node 模块中正常加载和调用；不要求库自身依赖 Fastify |
| npm Fastify 插件 | 使用原生 Fastify callback 或 async plugin 签名，通过 app.register 注册 |
| 本地项目扩展 | 使用相同的原生 Fastify 插件方式；模块内部可使用普通 npm 库及 Go 桥客户端 |

涉及 HTTP 路由和请求生命周期的 Node 扩展统一通过 Fastify 接入。普通 npm SDK、数据库或队列客户端可以在 Node 中正常工作，不要求它们自身实现 Fastify plugin 接口。其他 Web 框架的专属插件不会被自动解释为 Fastify 插件，也不为此增加适配层。

### 原生能力与生命周期

模块解析遵循应用自己的 package scope、ESM/CommonJS 和 package exports。保留 Fastify 注册顺序、encapsulation、decorators、hooks、schema、错误处理和关闭生命周期，不复制 request/reply，不把第三方插件改写为平台专有插件。

配置文件跨进程传递结构化数据；回调、连接池、SDK 实例和其他 JavaScript 对象在 Node 模块内部创建，并在原生生命周期中使用和释放。配置需要序列化不等于限制模块内部可使用的 Node 能力。

Go 桥客户端在应用扩展初始化和处理请求时可用，通过普通依赖传递或原生 Fastify decorator 组合，不增加第二套扩展注册、依赖或关闭框架。

npm 和本地来源不构成不同的扩展语义。包自身的 Node/Fastify 版本、系统依赖、原生 addon 和外部服务要求仍需满足；不承诺所有发布在 npmjs 上的包无条件兼容。

### 文件与依赖

继续区分原生运行能力与不可变产物的自动收集范围。项目内静态依赖与显式 includes 资源进入代次快照；计算得到的 import、任意 fs 读取和外部资源不能仅因代码运行在 Node 中就被宣称已自动追踪。npm 依赖仍由应用的 lockfile 和安装环境提供；恢复旧依赖版本需要对应安装环境，不能仅靠 generation rollback 保证。

## 4. 插件路由发现与所有权

CLI 已允许省略静态 routes，在候选 Node 启动期间通过原生 onRoute 收集路由，完成跨 Runtime 校验后冻结最终目录并发布。显式声明仍用于稳定 ID 和存在性断言；普通启动与回滚始终对照冻结结果，不根据环境改写已有代次。

本流程替代全部插件路由必须静态声明的旧契约：

1. 已知的源码路由和显式声明仍在构建期由 Core 校验，扫描校验通过后才写 staging。
2. 候选 Node 在私有、未对外就绪的状态运行插件初始化；构建进程不通过执行用户插件来发现文件或路由。
3. 在原生 Fastify boot 完成后，收集并冻结候选实际路由目录，由 Core 检查身份、重复、有效方法和跨 Go/Node 所有权。
4. 只有校验通过、最终 Manifest 及所需产物完成并通过 readiness 后，才允许发布；不修改已有不可变代次，不把尚未验证的候选交给公网。
5. 普通启动和回滚必须核对实际注册结果与被冻结的目录；环境变化导致路由变化时拒绝就绪。
6. 平台不能可靠判断的路由规则不得静默放行或改写为另一条规则。需要支持新的 Fastify pattern 或 constraints 时，由独立 fixtures 证明匹配和所有权语义。

当前已通过 fixtures 的额外规则是 Fastify 原生 OPTIONS *，包含真实 CORS/Gateway 和根路径验收；保留原始 *。constraints、可选/regex 参数、自定义方法及后置 onRoute 改写 URL/method 明确拒绝。采集时保留注册引用，readiness 前重新检查最终字段，避免后置 hooks 绕过所有权校验。

本流程仅发现 Fastify 注册的路由，不发现 Express 等其他框架内部的路由，也不引入为其他框架预留整个 URL 前缀的托管机制。Go Gateway 继续只匹配 Go 公网路由；其余请求由 Fastify 原生选择，Node 错误不回退到 Go。

## 5. 包职责与既有约束

保留现有十个包名和依赖方向，不为上述目标增加新的顶层框架包。shared 放必要的桥传输契约；go 负责私有 Go 入口及编译产物；node 负责客户端和原生 Fastify 组合；rescript 提供绑定；cli 负责启动、凭证、候选验收和代次切换；Core 保持路由、Manifest、身份和冲突规则的所有权。

不改写用户 go.mod/go.work，不动态加载 Go 包，不改变 Go module/internal 可见性规则，不因 Node-only handler、插件或资源变化重编译 Go。既有 WebSocket、Go 无停机更新和平台自动资源收集范围不因本规格而扩大。

## 6. 验收标准

- TS、ReScript 和本地 Fastify 扩展均能通过同一客户端向 Go 发送 JSON 并取得结果。
- 覆盖并发、输入校验、整数和时间表达、业务错误、Go 不可用、超时、取消及大小限制。
- 公网无法调用桥接口；错误凭证失败；业务桥、控制接口和 Node 代理凭证不能混用。
- Node-only 更新复用 Go；Go 桥变更重建 Gateway；失败恢复和 rollback 使用兼容接口，旧 Node 不误连不兼容 Gateway。
- 独立 npm 普通库、本地扩展及 npm Fastify 插件均使用原生 Node 模块加载；函数选项和连接对象在 Node 内创建，原生关闭流程释放资源。
- 保留现有 autoload/static 验收，扩展代表性的认证、请求体解析、schema/文档和连接型插件 fixtures；每个 fixture 说明确切支持的版本与前提。
- 路由自动采集必须覆盖生成路由、prefix、隐式 HEAD、冲突拒绝、启动不一致、更新和回滚；该任务验收前保留当前静态声明门槛。
- Fastify 版本匹配失败和资源缺失保留原始诊断；其他 Web 框架适配不进入实现或兼容承诺。

## 7. 关联规格

- 当前路由基线：2026-12-11-fastify-native-routing-design.md。
- Gateway middleware：2026-12-11-go-gateway-middleware-design.md。
- 既有构建和不可变代次约束：2026-12-10-polyroute-preview-design.md。

本文件记录实现契约，不覆盖 docs/progress.md 对实际平台、版本和验证限制的描述。发现、验收和正式启动可能重复执行插件初始化；用户扩展应按原生 onClose 释放资源，不能依赖启动仅执行一次的外部副作用。

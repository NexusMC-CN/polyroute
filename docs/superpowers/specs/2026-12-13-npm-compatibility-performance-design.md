# npm 兼容性与基础性能修复

## 范围与证据

用户要求修复兼容性审计确认的问题，并依据双机 ECS 报告处理基础性能。基线为 `80977b2`，在独立 worktree 实现；保留原工作区未提交内容。初始构建通过，定向测试 60 通过、1 网络测试跳过。

已复现：Gateway 改写公开 Host、丢失客户端地址；本地 CommonJS 目录 main 指向 JSON 时遗漏解析元数据；合法非严格 CommonJS 被按 ESM 解析；编码路径的 method miss 判定与首次路由不一致；直接严格 Runtime 启动允许后置 onRoute 修改清单路由。CLI options 的 JSON 限制、重复 boot 与资源收集范围属于跨进程生命周期约定，应提供原生应用注册示例，不序列化函数或连接对象。

## 决策

### 加载

保持 npm 包的 Node 原生解析，不修改第三方源码。本地 CommonJS 以 script 语义分析，ESM 以 module 语义分析；保留目录 require 解析经过的 package.json，即使目标是 JSON 或位于父目录。测试必须实际执行原始与复制后的模块，不能只比较文件列表。计算路径和任意 fs 访问仍通过显式 includes/应用资源约定管理；不宣称自动发现全部运行时文件。

### 请求来源

Gateway 保留原始 Host，并重新生成 X-Forwarded-For/Host/Proto；拒绝依赖客户端自报的转发链。私有 Node Runtime 仅信任回环 Gateway，继续要求随机代理 token。插件读取 request.host、hostname、ip、protocol 应看到公开请求的语义。嵌入宿主 Fastify 时保持宿主 trustProxy 策略。公网直接 HTTP 请求不把伪造 X-Forwarded-Proto 当作 TLS。

### Runtime 合同

method miss 检查使用与 Fastify 初始路由一致的 URL 规范化，同时保留原始 request.url。直接严格启动同样检查后置 URL/method 修改，候选发现和正式启动继续匹配冻结目录。不得把插件主动 404 标记为路由未命中。

### 性能

报告表明首先应验证连接复用。采用有界空闲连接池（每主机 512、总计 1024、30 秒回收），保留活动请求的并发能力及原有 deadline。相较仅调监听 backlog，此方案直接减少不必要的建连；相较 Node cluster，不改变应用内存和插件生命周期。用并发波次测试实际接受连接数，另提供同一 Fastify 进程与业务的 2/512 池容量 A/B 基准，记录 QPS、P99、建连、复用和事件循环延迟。测量注明本机 Windows，不冒充原 ECS 双机复测。

Bridge 的 64 在途、256 排队和字节预算保持有界。先定位真实饱和来源，不盲目提高预算或自动重试写操作。检查响应释放与下一次 admission 的顺序；只有可复现违反既有容量合同的情况才修复。

### 高级路由

用户已选择扩大兼容。Node 插件保留 Fastify pattern（可选参数、正则、同段多参数）并在实际 boot 后冻结；Host 字符串/正则与版本 constraints 序列化进入目录、Manifest 和路由身份，GET/HEAD 共享同条件身份。Node 原生 HTTP 方法允许通过 Fastify addHttpMethod 注册（CONNECT 隧道除外），Go/文件路由方法集合保持不变。Core 使用保守覆盖路径检查高级 Node 路由是否可能被 Go 遮蔽；不确定重叠拒绝，简单 Node wildcard 与更具体 Go 路由继续允许。Gateway 不执行 Node pattern，只验证 Node 元数据并转发。正式启动/回滚比较完整冻结条件。CLI JSON options 限制保留，通过本地原生注册模块传函数/实例，不修改第三方包。

## 验收

先加入聚焦失败测试，确认失败原因后实现。验证原生 Fastify 插件组合、WS/SSE、更新/回滚、私有头防伪与 Node-only Gateway 复用。运行结构检查、build、typecheck、相关测试和最终全套测试。记录基准环境、命令、原始结果和限制，保留历史 ECS 报告原始数据。

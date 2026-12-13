# Node 项目快照与 npm 运行兼容设计

## 目标与已确认选择

用户确认默认采用完整项目文件快照，保留代码和资源回滚。普通 npm 库不要求实现 Fastify 插件接口；在真实 Node 子进程中按原生 import/require 使用，应用依赖仍由部署的 node_modules 提供。

用户后续明确：目标是 PolyRoute 与应用依赖按照标准 Node/npm 方式共存，双方均不需要专门适配。产品代码不得加入按第三方包名区分的加载、包装或兼容分支。发布包仅保留 Fastify 核心与必要依赖，删除可选 Fastify 插件和其专用兼容测试；普通业务包只作为私有应用测试样本。

对比过的方案：静态依赖追踪无法覆盖计算路径；直接运行可变源码无法保留现有回滚保证；完整项目快照增加磁盘开销，但满足本次要求，选用第三种。

## 文件与运行语义

- 保留项目相对布局，把项目文件和空目录快照放在 generation 的 node/project/ 下，避免应用 manifest.json、go/ 或 node/ 与框架元数据冲突。
- 不打包、不改写 npm 依赖，不静态分析普通项目文件决定是否复制；保留本地 .node、.wasm、JSON、模板和任意后缀资源。计算出的本地 import/require、createRequire、包内自引用和相对 fs 读取保留 Node 原生语义。
- 排除 .git、.polyroute、node_modules、覆盖率目录和编译器内部缓存。npm/pnpm 的依赖布局和安装生成物保持在原应用目录；不会把所有生产依赖压成单文件。
- 增加 nodeSnapshot.exclude，相对项目根的 glob 列表，用于 logs/**、uploads/**、data/** 等可变文件。目录本身可匹配；被排除文件仍可用 process.cwd() 或绝对路径访问，但不参与快照与回滚。
- 不限制真实 Node 的 fs、网络、数据库、Redis、SMTP 或子进程 API。process.cwd() 继续为应用根目录；import.meta.url/__dirname 指向冻结的项目树。框架不把任意外部路径复制进代次。
- 项目内符号链接在复制前验证，只允许位于项目内的目标；目录环和越界明确报错。应用 node_modules 不遍历，包管理器正常符号链接不受影响。
- 本地插件模块共用 node/project/，已有 plugins[].includes 继续提供显式冻结资源路径。
- Node 文件清单、目录和字节进入 artifact 身份；开发轮询观察资源增删改，忽略真实编译器输出。Go 编译输入继续由 Gateway 指纹管理，Go-only 更新可复用上一份 Node 快照。
- 发现前后验证快照和可变输入；任何失败不发布 current 指针。保留 Node-only 不重建或重启 Gateway。

## 安装与第三方包边界

由 npm/pnpm 正常安装应用依赖，安装脚本、可选平台包、Prisma generate 和数据库迁移遵循各包的原生部署流程。原生扩展仍要求匹配操作系统、CPU、Node ABI 或 N-API 及系统动态库；不承诺跨平台复制二进制即可运行。

依赖可独立于 Fastify 使用；只有注册为 Fastify 插件时才受 Fastify 插件接口约束。Node 代次回滚不替换外部数据库或应用 node_modules。应用应在 onClose 释放连接，发现、验证和启动可能多次初始化，迁移独立执行。

## 验收

1. macOS 不依赖 127.0.0.2，HTTP/TLS 代理仍拒绝伪造转发信息并保留连接复用测试。
2. 冻结计算出的 ESM/CJS 路径、createRequire 依赖、无静态引用资源、空目录与本地二进制字节；添加、修改、删除均改变指纹。
3. 经公开 Gateway 使用真实 N-API 包、sql.js 的 Wasm 文件、Prisma 生成的客户端执行 SQLite 查询，并验证资源更新和回滚。
4. 普通 npm Redis/SMTP 客户端与本地协议测试服务通信，连接关闭随生命周期完成；测试不发送外部邮件。
5. 十包 build/typecheck/test、结构和 tarball 清单、仓库外真实 npm 安装及三平台 CI 通过。

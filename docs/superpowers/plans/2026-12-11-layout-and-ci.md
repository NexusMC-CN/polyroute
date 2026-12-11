# 功能目录与自动 CI 整理计划

**目标：** 按用户要求统一源码、测试及工具脚本的功能目录和文件命名；验证已有事务修复，提交并推送，启动 GitHub CI。

**设计：** 十个包名与公开入口保持兼容。包内 src 根目录只保留 index.ts / cli.ts 入口，其他代码进入 route、artifact、build、generation、runtime、command 等功能目录；test 按功能分目录，support 收纳辅助代码。代码文件名不用连字符，Go 平台后缀、ReScript 模块名和路由目录语义保留。移动后同步模块导入、mock、运行时子进程入口、模板和 fixture URL、文档以及包验证脚本。

**验证授权：** 本次用户已允许 CI 测试，替代原先不运行测试或构建的限制。

## 任务

- [x] 上一轮类型检查与定向回归通过：7 个文件、64 个用例；已单独提交事务修复。
- [x] 目录规范检查先产生 101 个预期违规；迁移后检查 95 个代码文件，违规为 0。
- [x] 迁移 69 个文件，修正导入、mock、模板、子进程、fixture 以及文档引用。目录迁移中的临时项目相对路径误改已纠正，并经全量测试覆盖。
- [x] 规则写入 AGENTS.md；新增 check:structure、clean、verify:packages；缩小 build 输出忽略范围，避免源码功能目录被忽略。
- [x] 工作流保留 workflow_dispatch，新增 push、pull_request，执行三平台构建、类型检查、测试和包内容验证。
- [x] 本地全量 26 个文件、311 个用例通过；十包构建、类型检查与 npm pack dry-run 文件清单检查通过；进度见 docs/progress.md。
- [x] 已审查、提交并将开发分支基于干净的远端 main 发布；仅推送本次改动，未包含旧的本地代理记录历史。PR #1 已合并到 main。
- [x] 已确认 push / pull_request 实际创建 CI，并检查三个平台的 job annotations。任务因 GitHub 账号付款／支出上限问题未启动，steps 为空；跨平台验收尚未完成，详见 docs/progress.md。

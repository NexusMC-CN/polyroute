# 开发输入与代次事务修复计划

**目标：** 手写 JS 触发开发更新；编译输出不触发更新循环；失败发布保留上一成功代次；CLI 通知与实际发布一致。

**执行约束：** 沿用原对话“不运行测试或构建”的要求。先补回归测试，再实现；本次只执行静态检查，不声称红绿验证通过。使用现有隔离工作区和开发分支。

**架构：** 在不可变代次元数据中记录编译器报告的输出及实际 Node 依赖路径。当前和上一成功代次一起原子写入 current.json，previous.json 仅兼容旧记录。Go 仍在正式端口切换前写指针，失败时使用提交返回的撤销动作恢复完整快照。成功提交后的清理失败只报告诊断。

## 方案选择

- 不按后缀或相邻源码猜测生成文件；使用 TS/ReScript 适配器已有的实际输出集合。
- 不继续顺序写两份权威指针或引入多文件恢复日志；单文件原子 rename 是提交点。
- 组合更新失败、Go 单独发布成功时，保留原错误诊断，同时发送新代次通知；已提交后不再次降级发布。
- 不修改十个包名、路由选择、Go package 映射或 Gateway 更新顺序。

## 任务 1：真实 Node 输入

- [x] cli/test/build-inputs.test.ts：已补手写 JS/MJS/CJS、扩展源码后缀、资源删除修复、生成输出不会触发更新的用例；未执行。
- [x] build-generation.ts：保存、校验并加载 generatedNodeFiles / nodeInputFiles。
- [x] build-app.ts：生成输出取自编译器；输入取自编译器与实际闭包；Go-only 复用记录；指纹不再解析可变编译输出；缺失依赖进入指纹。dist/lib/build 不再按目录名称被当作编译输出排除。

## 任务 2：原子指针与精确撤销

- [x] cli/test/supervisor-control.test.ts：已补 rename 失败、迁移、首次提交、重复提交、撤销、连续回滚和非法指针的用例；未执行。
- [x] current-generation.ts / supervisor-control.ts：单文件提交完整状态，兼容旧格式，返回撤销动作；GenerationManager 默认写入路径也使用同一事务。
- [x] restart-gateway.ts：失败恢复使用完整指针快照；generation-rollback.test.ts 已扩展 Go 失败、失败回滚、默认指针写入和提交后清理失败用例；未执行。

## 任务 3：通知与实际运行状态

- [x] cli/test/run-application.test.ts：已补组合失败后 Go 成功、提交后指纹或工作区清理失败、回滚通知和恢复后 PID 变化的用例；未执行。
- [x] run-application.ts：收窄失败处理；已发布代次在 finally 通知；避免已提交后的重复降级；同代次不同进程也通知；回滚和 Go-only 更新不替换最近一次 Node 编译的监听布局。
- [x] Node/Gateway 提交后的旧 Node 清理错误走诊断并返回已提交代次。
- [x] README 已更新存储格式与输入来源；已执行 git diff --check，并逐项静态审查源码和回归断言。

## 本次检查记录

- git diff --check：退出码 0。
- 逐个使用 node --check 检查 17 个变更 TypeScript 文件：语法错误 0，退出码 0。仅检查语法，不加载应用或执行测试，不做类型检查或 emit。
- 全仓静态检索 current.json / previous.json 使用点：运行时没有其他直接解析新指针格式的消费者。
- 未运行测试、类型检查和构建；未提交、推送或合并。上述完成项表示代码和用例已写入，并非运行验收通过。

## 留待执行的验证

### 后续授权后的验证记录

用户随后要求整理目录、提交并启用 CI，已允许运行测试。pnpm typecheck 退出码 0；CLI 输入、指针、运行通知、事务与产物复用，以及 TS / ReScript 构建适配器的定向测试共 7 个文件、64 个用例通过。完整命令行与三平台验收继续随目录迁移验证。

本次按用户要求不执行测试、类型检查或构建。待运行命令：

    pnpm exec vitest run --config vitest.config.ts packages/cli/test/build-inputs.test.ts packages/cli/test/supervisor-control.test.ts packages/cli/test/run-application.test.ts packages/cli/test/generation-rollback.test.ts packages/cli/test/artifact-reuse.test.ts
    pnpm --filter @nexusmc/polyroute-cli typecheck
    pnpm --filter @nexusmc/polyroute-cli test -- commands.test.ts

# 原生 cgo 构建

适用版本：`0.3.0`。[文档目录](index.md) · [依赖安装](dependencies.md) · [部署指南](deployment.md)。本文命令是使用说明，本次版本整理未执行构建或原生验收。

从 0.2.0-preview.0 起，应用 Go Gateway 支持原生 cgo；常驻入口自身保持纯 Go。启用方式沿用 Go：

```sh
CGO_ENABLED=1 CC=clang CXX=clang++ polyroute build
```

PowerShell 使用当前进程环境，不需要改全局设置：

```powershell
$env:CGO_ENABLED = '1'
$env:CC = 'C:/your-toolchain/bin/clang.exe'
$env:CXX = 'C:/your-toolchain/bin/clang++.exe'
polyroute build
```

使用真实安装的工具链路径。有效 GOOS/GOARCH、Go 版本、CGO_ENABLED、CC/CXX、CGO_CFLAGS/CPPFLAGS/CXXFLAGS/FFLAGS/LDFLAGS、PKG_CONFIG 及 C 编译器版本参与构建身份。启用 cgo 时缺少 C 编译器会在构建预检失败；实际编译、链接和候选启动仍是必需检查，不以 --version 成功代替。

## 源码和依赖

路由 package 中的 C/C++/头文件及子目录资源按原样映射，本地 native 源文件、头文件和 Go 依赖变更改变 Gateway identity。直接 import C 的文件路由在 CGO_ENABLED=0 时于写 staging 前拒绝；非当前平台的 helper 继续由 Go build constraints 选择。第三方 module 保留原生位置和构建机制，不维护库名专用补丁，不修改 go.mod/go.sum/go.work。

普通可导入 cgo package（包括 middleware、Bridge 和 registrar）的相对资源也进入稳定指纹，覆盖头文件间接包含的子目录 `.inc` 等非 Go 枚举文件；拒绝资源中的符号链接。构建子进程在保留有效 `CGO_CPPFLAGS` 的基础上追加框架私有摘要宏，让这些资源变化同时使 Go 原生缓存失效；不修改当前进程环境、用户源码或模块文件，也不强制全量重编译标准库。

映射后的路由 package 不是原始目录的同一绝对位置，不能依赖逃出该 package 的相对 C include/link 路径；需要这些布局时使用普通可导入 Go package，或由原生工具链提供稳定的 include/lib 路径。框架不改写 C 预处理指令或第三方源码。

## 系统库与缓存

系统安装的 C 动态库、外部头文件和 pkg-config 数据不自动打包或冻结。Go 原生构建缓存本身也不能检测所有外部 C 库替换；更换它们后执行 `go clean -cache` 并重新 `polyroute build`，在声明的目标运行环境重新验收。部署负责 ABI、目标架构、系统动态库搜索路径和版本；缺库导致的程序启动失败会阻止候选发布。

代次回滚恢复 Go/Node/入口代码产物，不会恢复系统库、node_modules、数据库或原生进程外的状态。跨平台编译成功不等于对应系统已运行通过。

## 验收入口

`packages/go/test/gateway/cgo.test.ts` 使用真实 C helper/header，验证公开结果、头文件/C 源/flags 身份变化、无文件路由 middleware 与普通 native helper 的嵌套资源更新、registrar discovery 更新、符号链接拒绝、禁用 cgo 与缺编译器诊断。设置 `POLYROUTE_CGO_TEST=1` 并提供可用 CC/CXX 运行 native 用例；默认完整测试保留明确跳过。CI 矩阵另有强制 native cgo 步骤，Windows 编译器下载固定版本并核对 SHA-256。实际完成的平台以本轮进度记录/远端 checks 为准。

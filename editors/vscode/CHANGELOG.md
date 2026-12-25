# Changelog

All notable changes to **Otter FPGA Toolkit - 水獭FPGA工具集** are documented in this file.

## [2.2.1] - 2026-12-25

### Fixed
- **工作区位于 `work/` 等祖先目录时的增量索引误排除修复**：增量更新（`updateFile`）改为仅相对工作区根检查排除目录，不再因工程父路径包含 `work`（如 `D:/work/my_proj` 或 `/home/runner/work/...`）而丢弃文件索引。
- **Linux x64 仓库可执行权限与双平台 OIDC 自动发布**：固定 `vendor/verible/linux-x64/verible-verilog-syntax` 的 Git `100755` 可执行位，并接入 GitHub Actions Trusted Publishing 自动同步发布 `win32-x64` 与 `linux-x64` 双平台包。

## [2.2.0] - 2026-12-24

### Added
- **跨文件导航与索引大升级**：支持 `` `include "..." `` / `` `include <...> `` 的 `Ctrl+Click` 链接与来源提示，自动发现 `.core`（FuseSoC）、`.f`（`+incdir+`）、`.xpr`（Vivado）与工作区头文件目录；支持传递 include、`pkg::sym`、`import pkg::*;`、`interface` / `modport`、`typedef` / `enum` / `function` / `task` / `` `define `` 跨文件跳转、悬停与补全。
- **大纲与引用查找**：新增 `DocumentSymbolProvider`（`Ctrl+Shift+O`）和 `ReferenceProvider`（`Shift+F12`）。
- **`.svh`/`.vh` 宿主反查与编译单元联编**：检查头文件片段时自动寻找引用它的宿主 `.sv` 联合编译，并将诊断映射回原头文件；检查宿主 `.sv` 时自动纳入传递 `import` 的 `package` 与 `interface` 文件，并将头文件报错以 `relatedInformation` 透传到对应 `` `include `` 行。
- **多 EDA 综合兼容预检**：新增命令 `Otter: 检查多 EDA 综合兼容性`（`otter-fpga.checkEdaCompat`）与配置 `otterFpga.edaCompatProfile`（`vivado` / `portable` / `efinity` / `gowin`），纯内存快速检测未配对 `` `ifdef ``、重复声明、未驱动输出端口（`[Synth 8-3848]` 风险）及跨厂商可移植性问题。
- **可选命名与注释风格检查**：新增命令 `Otter: 检查 RTL 命名与注释规范`（`otter-fpga.checkCodingRules`）与开关 `otterFpga.enableCodingDiagnostics`（默认关闭，按需开启）。
- **Linux x64 原生支持**：首次同时提供 `win32-x64` 与 `linux-x64` 双平台包，均自带对应平台 Verible 解析器。

### Changed & Fixed
- **CST 排版与一键例化增强**：支持多行参数三目条件链对齐、例化列对齐（超长连接隔离）、`.svh` / `package` 作用域、`const ref`、`define` 宏体保护及首字节越界修复；`Ctrl+1` 一键例化排除 `localparam` 并支持完整 SystemVerilog 模块头。
- **悬停与索引提速**：新增单文档解析缓存与增量索引更新，优化 Hover 紧凑展示边界、位宽对齐与行尾注释提取。
- **TextMate 高亮与缩进修复**：统一数字字面量作用域，修复关键字/规则优先级与正则回溯，补齐 SystemVerilog/Verilog 缩进规则。
- **跨平台工具自动发现**：`xvlog` 发现支持 Linux `/tools/Xilinx`、`/opt/Xilinx`、`/opt/AMD` 以及 Vivado 2025+ `<ver>/Vivado/bin` 目录结构；ModelSim/Questa 语法检查自动在隔离临时目录先执行 `vlib work`。
- **WaveDrom 导出修复**：修复未保存临时文档导出 SVG 时默认路径落入安装目录的问题。
- **轻量化打包**：零外部 `node_modules` 运行依赖，VSIX 体积精简至 ~1–2 MB。

## [2.1.20] - 2026-09-22

- 新增纯内存渲染与并排 WaveDrom 时序预览（`Alt+W`）、缩放平移、点击信号定位源码与 SVG 导出。

## [2.1.19] - 2026-09-16

- 引入基于 Verible CST 的声明排版引擎与统一格式化 CLI 核心（`format-cli.js`）。

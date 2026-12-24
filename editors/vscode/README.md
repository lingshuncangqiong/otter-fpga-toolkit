# Otter FPGA Toolkit - 水獭FPGA工具集

面向 FPGA Verilog / SystemVerilog 开发的轻量、自包含 VS Code 扩展：涵盖一键例化、Verible CST 排版、多编译器语法检查、跨文件导航 / Hover / 大纲 / 引用 / 层次树、多 EDA 综合兼容预检、可选风格检查与纯内存 WaveDrom 时序图预览。

- **Marketplace ID**：[`Otter-xiaoxiaoxuwang.otter-fpga-toolkit`](https://marketplace.visualstudio.com/items?itemName=Otter-xiaoxiaoxuwang.otter-fpga-toolkit)
- **开源仓库与问题反馈**：[github.com/lingshuncangqiong/otter-fpga-toolkit](https://github.com/lingshuncangqiong/otter-fpga-toolkit)
- **支持平台**：Windows x64 (`win32-x64`)、Linux x64 (`linux-x64`)；自带对应平台的 Verible 解析器与 WaveDrom 引擎，零外部 npm 运行依赖、离线可用。

## 安装与更新

- 在 VS Code 扩展商店搜索 `Otter FPGA Toolkit` 或 `Otter-xiaoxiaoxuwang.otter-fpga-toolkit` 直接安装与更新。
- 手动安装 VSIX 时，在扩展页右上角 `...` 选择 **Install from VSIX...**，选取对应平台（`win32-x64` 或 `linux-x64`）的安装包后重新加载窗口即可。

## 核心功能

### 1. 一键例化（`Ctrl+1` / `Ctrl+Shift+I`）

光标放在包含 `module` 声明的 Verilog / SystemVerilog 文件中（或选中目标 `module` 头），按 `Ctrl+1` 自动生成对齐的例化模板（自动跳过 `localparam`，支持完整 SV 模块头与端口注释保留）：

```verilog
// 输入:
module test_module #(
    parameter P_DATA = 16
)(
    input  clk,
    output data
);

// 按 Ctrl+1 → 生成:
test_module #(
    .P_DATA       (P_DATA       ) // parameter P_DATA = 16
) test_module_U0 (
    .clk          (clk          ),// input  clk
    .data         (data         ) // output data
);
```

### 2. Verible CST 代码排版（`Ctrl+L`）

- 无选区时只整理当前行；全文整理使用 **Ctrl+A → Ctrl+L**。选区外不改，列宽参考完整所属 `module` / `generate` 作用域。
- 使用包内自带的 Verible 解析器生成真实 CST（具体语法树），统一对齐 `parameter` / `localparam` / `reg` / `logic` / `wire` / 独立 `genvar`、`package` 与 `.svh` 声明、多行参数三目条件链以及相邻模块例化的参数/端口连接列。
- 自动保护 `` `define `` 宏体与多维/unpacked 数组；输入解析失败绝不修改文件，输出重解析校验 token 序列以确保零语义改动。
- 保留原文件每行的 `CRLF/LF/CR`、混合换行与 UTF-8 BOM。未覆盖结构保留原文并记录在“输出 → Otter FPGA Toolkit 排版”，不弹窗打扰。

支持通过随包 CLI 或 VS Code 命令在脚本/自动化流程中复用同一排版核心：

```powershell
node .\format-cli.js --check path/to/module.sv
node .\format-cli.js --write path/to/module.sv
node .\format-cli.js --write --start-line 20 --end-line 80 path/to/module.sv
node .\format-cli.js --check --json path/to/module.sv
```

```javascript
const result = await vscode.commands.executeCommand(
    'otter-fpga-toolkit.formatFile',
    { mode: 'check', file: '/path/to/module.sv' }
);
```

### 3. 多编译器语法检查（`xvlog` / `iverilog` / `modelsim`）

在设置 `Otter FPGA Toolkit → Lint Tool` 中选择编译器：

| 工具 | 速度 | 说明 |
|------|------|------|
| `auto`（默认） | 快 | `.sv` / `.svh` 优先 `xvlog`，`.v` / `.vh` 优先 `iverilog`；未安装时尝试另一工具 |
| `iverilog` | ~400 ms | 需安装 Icarus Verilog |
| `xvlog` | 数秒 | 需安装 Vivado（支持自动发现 Windows / Linux 及 Vivado 2025+ 安装目录） |
| `modelsim` | 中等 | 需安装 ModelSim / Questa（独立临时目录自动先跑 `vlib work`） |

- **`.svh` / `.vh` 宿主反查与编译单元**：检查无 `module` / `package` / `interface` 定义的头文件片段时，自动查找引用它的宿主 `.sv` 联合编译并将错误映射回原头文件；检查宿主 `.sv` 时，自动按依赖顺序纳入传递 `import` 的 `package` 与 `interface` 文件，并把头文件报错通过 `relatedInformation` 透传到对应 `` `include `` 行。
- **自动发现头文件目录**：保留用户配置的 `verilogInstantiate.includePaths`（支持 `${workspaceFolder}` 与相对路径），同时自动追加 `.core`、`.f`（`+incdir+`）、`.xpr` 与工作区匹配目录。
- **独立临时目录隔离**：所有编译器均在系统临时目录的独立 `otter-*` 目录中运行并自动清理，不污染工程源码目录。
- 命令面板可执行 `Verilog: xvlog 检查当前文件` 显式用 `xvlog` 检查当前文件。

### 4. 多 EDA 综合兼容预检（离线、零外部工具）

命令面板执行 **`Otter: 检查多 EDA 综合兼容性`**（`otter-fpga.checkEdaCompat`），无需启动 Vivado / Questa，纯内存快速检测常见综合与跨厂商踩坑：

- **通用错误/风险（所有 profile 启用）**：未配对的 `` `ifdef`` / `` `ifndef`` / `` `elsif`` / `` `else`` / `` `endif ``、模块作用域重复声明、ANSI 端口在模块体重复声明、声明了但无驱动的 `output` 端口（Vivado `[Synth 8-3848]` 接地风险）。
- **多厂商可移植性检查（切换 `otterFpga.edaCompatProfile` 为 `portable` / `efinity` / `gowin`）**：额外提示 `package/import`、非压缩 `struct`、`for (int ...)` 内联声明与静态强转 `int'(...)` 等在部分综合器中不受支持的语法。

### 5. 跨文件跳转、Hover、补全、大纲、引用与模块层次树

- **`` `include `` 链接与跨文件跳转（`F12` / `Ctrl+Click`）**：支持模块内外 `` `include `` 跳转与来源提示，支持传递 include、`pkg::sym`、`import pkg::*;`、`interface` / `modport`、`typedef` / `enum` / `function` / `task` / `` `define `` 跳转、跨文件 Hover 签名与补全。
- **大纲与引用**：支持 `Ctrl+Shift+O` 文件大纲与 `Shift+F12` 作用域/宿主感知引用查找。
- **端口方向内联提示（Inlay Hints）**：可选在例化括号内显示 `param` / `input` / `output` / `inout`（支持普通 RTL、Vivado `.xci` / `.bd` 元数据及本机 Vivado `unisims` 原语）；可通过 `verilogInstantiate.enablePortDirectionHints` 开启（默认关闭）。
- **模块层次树**：点击 RTL 编辑器右上角层次图标，在底部 `Otter FPGA → 模块层次` 面板浏览当前模块向下展开的例化树。

### 6. WaveDrom 注释波形预览（`Alt+W`）

在 Verilog / SystemVerilog 注释（`// ```wavedrom` … `// ``` `）或 Markdown 围栏中编写 WaveDrom JSON/JSON5：

- 点击代码块上方 CodeLens 或按 `Alt+W` 并排打开实时波形预览，支持独立页签、适应宽度、查看全图、1:1、`Ctrl/Cmd + 滚轮` 缩放与拖动平移。
- 点击波形中的信号名直接定位并高亮左侧 RTL 源码中的对应端口或声明。
- 纯内存渲染，不在工程目录留临时文件；点击“导出 SVG”显式保存矢量图。

### 7. 可选命名与注释风格检查（默认关闭）

针对希望统一 RTL 命名与文档注释风格的团队，提供可选命令 **`Otter: 检查 RTL 命名与注释规范`**（`otter-fpga.checkCodingRules`），支持未保存缓冲检查：

- 默认完全关闭，不打扰任何常规工程；如需在保存/打开时自动检查，可在设置中开启 `otterFpga.enableCodingDiagnostics`。
- 检查常见端口/信号前缀规范（如 `i_`/`o_`/`r_`/`w_`/`P_` 与 AXI/AXIS 常见字段例外）、`always_ff`/`always_comb` 赋值与自保持结构以及文件头注释完整性。

### 8. 高亮与约束文件支持

- 深度增强 Verilog / SystemVerilog 语法高亮（完整例化连接表达式、数字字面量、宏与关键字优先级）及缩进规则。
- 内置常见 FPGA 约束文件高亮：`.xdc`（Vivado）、`.sdc`（时序约束）、`.cst`（Gowin 物理约束）。

## 设置项

| 设置 | 默认值 | 说明 |
|------|--------|------|
| `verilogInstantiate.tabSize` | `4` | 缩进空格数（`1`–`16`，例化与排版共用） |
| `verilogInstantiate.lintTool` | `auto` | 语法检查工具（`auto` / `xvlog` / `iverilog` / `modelsim`） |
| `verilogInstantiate.xvlogPath` | `"xvlog"` | 自定义 `xvlog` 路径（留默认时自动搜索 Vivado 安装目录与 `PATH`） |
| `verilogInstantiate.autoLintOnSave` | `true` | 保存时自动运行语法检查 |
| `verilogInstantiate.lintOnOpen` | `false` | 打开文件时自动运行语法检查 |
| `verilogInstantiate.lintOnActiveEditorChange` | `false` | 切换活动编辑器时自动运行语法检查 |
| `verilogInstantiate.enableCompletion` | `true` | 启用模板与跨文件符号补全 |
| `verilogInstantiate.enablePortDirectionHints` | `false` | 在例化连接前显示 `param`/`input`/`output`/`inout` 内联提示 |
| `verilogInstantiate.workspaceIndexMaxFiles` | `5000` | 工作区索引上限文件数 |
| `verilogInstantiate.workspaceIndexMaxFileSizeKB` | `2048` | 未打开 RTL 文件的索引大小上限（KB） |
| `verilogInstantiate.workspaceIndexExclude` | Git/Node/Vivado 生成目录等 glob | 工作区 RTL 索引排除规则 |
| `verilogInstantiate.iverilogIgnoreMissingModule` | `true` | `iverilog` 忽略找不到外部例化模块的错误 |
| `verilogInstantiate.includePaths` | `[]` | 自定义头文件搜索路径（保留配置并自动追加 `.core`/`.f`/`.xpr` 目录） |
| `otterFpga.edaCompatProfile` | `"vivado"` | 多 EDA 综合兼容预检目标（`vivado` / `portable` / `efinity` / `gowin`） |
| `otterFpga.enableCodingDiagnostics` | `false` | 保存/打开时自动运行可选的命名与注释风格诊断（默认关闭） |

## 许可

本扩展与共享 Core 采用 [MIT License](LICENSE)。随附的 Verible（Apache-2.0）、WaveDrom（MIT）与 JSON5（MIT）保留各自原许可，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

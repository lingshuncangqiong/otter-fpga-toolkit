# Third-Party Notices

**Otter FPGA Toolkit - 水獭FPGA工具集** 扩展本体与共享 Core 代码采用 MIT License（Copyright (c) 2026 小水獭），见同目录 `LICENSE`。本包随附以下第三方组件，各自保留其原始版权与许可证：

## Verible (`vendor/verible/`)

- 上游项目：[chipsalliance/verible](https://github.com/chipsalliance/verible)
- 许可证：Apache License 2.0，完整文本见 `vendor/verible/LICENSE.txt`。
- 随包提供对应目标平台（`win32-x64` 或 `linux-x64`）的 `verible-verilog-syntax` 解析器二进制及来源摘要 `SOURCE.json`，运行时直接调用包内解析器，不联网下载。

## WaveDrom & JSON5 (`vendor/wavedrom/`)

- **WaveDrom**：MIT License，完整文本见 `vendor/wavedrom/LICENSE.WaveDrom`。
- **JSON5**：MIT License，完整文本见 `vendor/wavedrom/LICENSE.JSON5`。
- 运行时纯内存渲染时序图 SVG，不依赖外部网络服务。

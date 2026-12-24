'use strict';

const path = require('node:path');

function parseErrorPrefix(options = {}) {
    if (typeof options.errorPrefix === 'string' && options.errorPrefix.trim()) {
        return options.errorPrefix.trim();
    }
    if (options.readOnly || options.mode === 'check' || options.mode === 'preview') {
        return 'Verible 解析失败（只读检查）';
    }
    return 'Verible 解析失败，输入未写入';
}

function resolveParser(options = {}) {
    const explicit = options.parserPath || process.env.OTTER_RTL_CODING_VERIBLE;
    if (explicit) return path.resolve(explicit);
    const platform = `${process.platform}-${process.arch}`;
    if (!['win32-x64', 'linux-x64'].includes(platform)) {
        throw new Error(`${parseErrorPrefix(options)}：没有随包 ${platform} 解析器；请用 parserPath 或 OTTER_RTL_CODING_VERIBLE 明确指定`);
    }
    return path.resolve(__dirname, '../../../vendor/verible', platform,
        process.platform === 'win32' ? 'verible-verilog-syntax.exe' : 'verible-verilog-syntax');
}

module.exports = {resolveParser, parseErrorPrefix};

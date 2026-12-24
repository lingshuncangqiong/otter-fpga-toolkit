'use strict';

function capabilities() {
    return {
        tool: 'otter-rtl-coding',
        action: 'format',
        interfaceVersion: 1,
        coverageNote: '只整理支持的声明、端口和例化版式；unchanged 不代表文件头、注释或整份 RTL 已符合规范。',
        modes: ['check', 'write'],
        supportedExtensions: ['.v', '.sv', '.vh', '.svh'],
        lineNumbering: '1-based-inclusive',
        exitCodes: {success: 0, formattingRequired: 1, error: 2}
    };
}


module.exports={capabilities};

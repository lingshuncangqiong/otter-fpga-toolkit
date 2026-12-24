'use strict';

const notCovered = ['module headers and comment completeness/style', 'register necessity and cycle correctness', 'FSM role inference',
    'protocol and comment semantics', 'functional simulation', 'synthesis and timing'];

function capabilities() {
    return {tool: 'otter-rtl-coding', action: 'check-naming', interfaceVersion: 1,
        coverageNote: '只检查支持范围内的声明命名；clean 不代表文件头、中文注释、时序或功能已符合规范。',
        supportedExtensions: ['.v', '.sv', '.vh', '.svh'], lineNumbering: '1-based-inclusive',
        exitCodes: {noViolations: 0, violations: 1, error: 2}};
}

function buildResult(result, context = {}) {
    const {absolutePath, ...checks} = result;
    const violationCount = result.diagnostics.filter(item => item.severity !== 'warning').length;
    const warningCount = result.diagnostics.length - violationCount;
    return {...capabilities(), ...context, ...(absolutePath ? {file: absolutePath} : {}), ...checks,
        violationCount, warningCount, ok: violationCount === 0,
        status: violationCount ? 'violations' : result.skipped.length ? 'partial' : warningCount ? 'warnings' : 'clean',
        wrote: false, notCovered};
}

module.exports = {capabilities, buildResult, notCovered};

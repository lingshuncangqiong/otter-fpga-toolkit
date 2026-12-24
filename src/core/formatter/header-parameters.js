'use strict';

const {readTernaryTable} = require('./parameter-ternary');

// Verible 使用 UTF-8 字节位置；模块头多行参数只改已有行的声明头与续行缩进。
function leaves(node) {
    if (!node) return [];
    if (Number.isInteger(node.start) && Number.isInteger(node.end)) return [node];
    return (node.children || []).flatMap(leaves);
}

function headerParameters(parsed, lines, parseLine, splitLine, maskNonCode, tab) {
    const declarations = [], byLine = new Map(), covered = new Set(), skipped = [];
    const source = parsed.source;
    const starts = [];
    let offset = 0;
    for (const line of lines) {starts.push(offset); offset += Buffer.byteLength(line, 'utf8') + 1;}
    function position(byte) {
        let low = 0, high = starts.length;
        while (low + 1 < high) {
            const middle = (low + high) >>> 1;
            if (starts[middle] <= byte) low = middle;
            else high = middle;
        }
        return {line: low, column: source.subarray(starts[low], byte).toString('utf8').length};
    }
    function visit(node, inHeader = false) {
        if (!node) return;
        inHeader ||= node.tag === 'kModuleHeader';
        const children = node.children || [];
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (inHeader && child?.tag === 'kParamDeclaration') {
                declarations.push({node: child, comma: children[i + 1]?.tag === ',' ? children[i + 1] : null});
            } else visit(child, inHeader);
        }
    }
    visit(parsed.tree);
    for (const {node, comma} of declarations) {
        const tokens = leaves(node);
        if (!tokens.length) continue;
        const first = position(tokens[0].start), last = position(comma?.end ?? tokens.at(-1).end);
        for (let i = first.line; i <= last.line; i++) covered.add(i);
        const skip = reason => skipped.push({start: tokens[0].start, tag: node.tag, reason});
        const parts = lines.slice(first.line, last.line + 1).map(splitLine);
        if (parts.some(part => !part)) {skip('模块头参数含块注释或跨行字符串，保留原文'); continue;}
        const statement = source.subarray(tokens[0].start, comma?.end ?? tokens.at(-1).end).toString('utf8');
        if (maskNonCode(statement).includes('`')) {skip('模块头参数含宏/预处理，保留原文'); continue;}
        if (parts[0].code.slice(0, first.column).trim() ||
            parts.at(-1).code.slice(last.column).trim()) {
            skip('模块头参数与其它声明/代码共行，保留原文'); continue;
        }
        const typeAssignment = node.children?.find(child => child?.tag === 'kTypeAssignment');
        if (typeAssignment && first.line !== last.line) {
            skip('跨行类型参数，保留原文'); continue;
        }
        const type = node.children?.find(child => child?.tag === 'kParamType') || typeAssignment;
        const name = type?.children?.find(child => child?.tag === 'SymbolIdentifier') ||
            type?.children?.find(child => child?.tag === 'kUnqualifiedId')?.children?.find(child => child?.tag === 'SymbolIdentifier');
        const assign = node.children?.find(child => child?.tag === 'kTrailingAssign');
        const equals = typeAssignment ? typeAssignment.children?.[1] : assign?.children?.[0];
        const expression = leaves(typeAssignment ? typeAssignment.children?.[2] : assign?.children?.[1]);
        const entry = parseLine(lines[first.line], tab);
        if (!/^(parameter|localparam)$/.test(tokens[0].tag) || !name ||
            !equals || !expression.length || position(equals.end).line !== first.line ||
            !entry?.hasEq || entry.name !== source.subarray(name.start, name.end).toString('utf8')) {
            skip('未覆盖的模块头参数声明结构，保留原文'); continue;
        }
        const multi = first.line !== last.line;
        const eqColumn = position(equals.end).column;
        const valueEnd = multi ? parts[0].code.length : position(tokens.at(-1).end).column;
        entry.eq = parts[0].code.slice(eqColumn, valueEnd).trim();
        entry.tail = multi ? '' : comma ? ',' : '';
        entry.continues = multi;
        entry.continuationEnd = last.line;
        entry.continuations = [];
        if (multi && !typeAssignment) entry.ternaryTable = readTernaryTable(assign.children[1],
            {source, position, firstLine: first.line, lastLine: last.line, leaves});
        // 字符串和注释不是括号 token。以首续行所在层为基准，保留已有折行。
        let depth = 0, cursor = 0;
        const changeDepth = token => {
            if (['(', '[', '{', "'{"].includes(token.tag)) depth++;
            else if ([')', ']', '}'].includes(token.tag)) depth = Math.max(0, depth - 1);
        };
        while (cursor < expression.length && position(expression[cursor].start).line === first.line) changeDepth(expression[cursor++]);
        const baseDepth = depth;
        for (let line = first.line + 1; line <= last.line; line++) {
            const onLine = [];
            while (cursor < expression.length && position(expression[cursor].start).line === line) onLine.push(expression[cursor++]);
            let closing = 0;
            for (const token of onLine) {
                if (![')', ']', '}'].includes(token.tag)) break;
                closing++;
            }
            const terminal = line === last.line;
            entry.continuations.push({line, level: Math.max(0, depth - closing - baseDepth), terminal,
                tail: terminal && comma ? ',' : '',
                code: terminal ? parts.at(-1).code.slice(0, comma ? position(comma.start).column : last.column).trim() : undefined});
            for (const token of onLine) changeDepth(token);
        }
        byLine.set(first.line, entry);
    }
    return {byLine, covered, skipped};
}

module.exports = {headerParameters};

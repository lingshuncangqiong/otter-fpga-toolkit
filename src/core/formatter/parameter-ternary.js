'use strict';

// 仅识别已有逐行 condition ? literal : 的 false-chain，不创建折行或展开表达式。
function readTernaryTable(expression, {source, position, firstLine, lastLine, leaves}) {
    const span = node => {
        const tokens = leaves(node);
        return tokens.length ? {start: tokens[0].start, end: tokens.at(-1).end} : null;
    };
    const raw = (start, end) => source.subarray(start, end).toString('utf8');
    function unwrap(node) {
        while (node) {
            const children = (node.children || []).filter(Boolean);
            if (node.tag === 'kExpression' && children.length === 1) node = children[0];
            else if (node.tag === 'kParenGroup' && children.length === 3 &&
                children[0].tag === '(' && children[2].tag === ')') node = children[1];
            else return node;
        }
    }
    function simple(node) {
        const value = unwrap(node), tokens = leaves(value);
        return value?.tag === 'kNumber' || tokens.length === 1 &&
            ['SymbolIdentifier', 'TK_StringLiteral', 'TK_DecNumber', 'TK_RealNumber', 'TK_UnBasedNumber'].includes(tokens[0].tag);
    }
    const contains = (node, tag) => node?.tag === tag || (node?.children || []).some(child => contains(child, tag));
    const whole = span(expression);
    if (!whole) return null;
    const rows = [];
    let node = unwrap(expression), start = whole.start;
    while (node?.tag === 'kConditionExpression') {
        const [condition, question, truth, colon, alternative] = node.children || [];
        const conditionSpan = span(condition), truthSpan = span(truth), falseSpan = span(alternative);
        if (question?.tag !== '?' || colon?.tag !== ':' || !conditionSpan || !truthSpan || !falseSpan ||
            contains(condition, 'kConditionExpression') || contains(condition, 'kReferenceCallBase') || !simple(truth)) return null;
        const line = firstLine + rows.length;
        if ([start, conditionSpan.end - 1, question.start, truthSpan.start, truthSpan.end - 1, colon.start]
            .some(offset => position(offset).line !== line)) return null;
        rows.push({line, condition: raw(start, conditionSpan.end).trim(), truth: raw(truthSpan.start, truthSpan.end).trim()});
        node = unwrap(alternative);
        start = falseSpan.start;
    }
    // 单个三目和其它折行继续采用既有续行路径。
    const terminal = span(node);
    if (rows.length < 2 || !terminal || !simple(node) || lastLine !== firstLine + rows.length ||
        position(start).line !== lastLine || position(terminal.end - 1).line !== lastLine) return null;
    const closing = leaves(expression).filter(token => token.start >= terminal.end);
    if (closing.some(token => token.tag !== ')' || position(token.start).line !== lastLine)) return null;
    rows.push({line: lastLine, terminal: true, value: raw(start, terminal.end).trim(), closing: closing.map(token => raw(token.start, token.end)).join('')});
    return {rows};
}

function ternaryColumns(entries, columns, tab) {
    const tables = entries.filter(entry => entry.ternaryTable).map(entry => entry.ternaryTable);
    if (!tables.length) return null;
    const rows = tables.flatMap(table => table.rows);
    const toTab = column => Math.ceil(column / tab) * tab;
    const conditionWidth = Math.max(...rows.filter(row => !row.terminal).map(row => row.condition.length));
    const question = toTab(columns.vc + conditionWidth);
    const value = toTab(question + 1);
    const colon = value + Math.max(...rows.map(row => (row.terminal ? row.value : row.truth).length)) + 1;
    const closingWidth = Math.max(1, ...rows.filter(row => row.terminal).map(row => row.closing.length));
    // 这个结构的实际字段决定整组尾列，不用旧的96/120上限破坏已识别的表格。
    const singleValueEnd = Math.max(columns.vc, ...entries.filter(entry => entry.hasEq && !entry.continues)
        .map(entry => columns.vc + entry.eq.length));
    return {question, value, colon, cc: Math.max(colon + closingWidth, singleValueEnd)};
}

function renderTernaryRow(row, columns, start = columns.vc) {
    const table = columns.ternary;
    if (row.terminal) {
        let text = ' '.repeat(table.value) + row.value;
        if (row.closing) text += ' '.repeat(Math.max(0, table.colon - text.length)) + row.closing;
        return text;
    }
    let text = row.condition;
    text += ' '.repeat(Math.max(0, table.question - start - text.length)) + '?';
    text += ' '.repeat(Math.max(0, table.value - start - text.length)) + row.truth;
    text += ' '.repeat(Math.max(0, table.colon - start - text.length)) + ':';
    return text;
}

module.exports = {readTernaryTable, ternaryColumns, renderTernaryRow};

'use strict';

function charDisplayWidth(codePoint) {
    if (!Number.isInteger(codePoint) || codePoint < 0) {
        return 0;
    }
    if (
        codePoint >= 0x1100 && (
            codePoint <= 0x115f ||
            codePoint === 0x2329 ||
            codePoint === 0x232a ||
            (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
            (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
            (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
            (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
            (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
            (codePoint >= 0xff00 && codePoint <= 0xff60) ||
            (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
            (codePoint >= 0x20000 && codePoint <= 0x3fffd)
        )
    ) {
        return 2;
    }
    return 1;
}

function stringDisplayWidth(text) {
    let width = 0;
    for (const ch of String(text || '')) {
        width += charDisplayWidth(ch.codePointAt(0));
    }
    return width;
}

function isSeparatorCell(cell) {
    return /^:?-{3,}:?$/.test(cell);
}

function isSeparatorRow(cells) {
    return cells.length > 0 && cells.every(isSeparatorCell);
}

function formatSeparatorCell(cell, width) {
    const leftColon = cell.startsWith(':');
    const rightColon = cell.endsWith(':');
    if (leftColon && rightColon) {
        return `:${'-'.repeat(Math.max(3, width - 2))}:`;
    }
    if (leftColon) {
        return `:${'-'.repeat(Math.max(3, width - 1))}`;
    }
    if (rightColon) {
        return `${'-'.repeat(Math.max(3, width - 1))}:`;
    }
    return '-'.repeat(Math.max(3, width));
}

function splitMarkdownTableCells(inner) {
    const text = String(inner ?? '');
    const cells = [];
    let current = '';
    let inBacktick = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length) {
            current += ch + text[i + 1];
            i += 1;
            continue;
        }
        if (ch === '`') {
            inBacktick = !inBacktick;
            current += ch;
            continue;
        }
        if (ch === '|' && !inBacktick) {
            if (text[i + 1] === '|') {
                current += '||';
                i += 1;
                continue;
            }
            cells.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());
    return cells;
}

function parseTableCommentLine(line) {
    const match = String(line ?? '').match(/^(\s*)\/\/\s*\|(.+)\|\s*$/);
    if (!match) {
        return null;
    }
    const indent = match[1];
    const cells = splitMarkdownTableCells(match[2]);
    if (cells.length < 2) {
        return null;
    }
    return { indent, cells };
}

function findHeaderLineLimit(lines, parsed) {
    if (parsed?.tree && parsed?.source) {
        const stack = [parsed.tree];
        let minStart = Infinity;
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) continue;
            if (node.tag === 'kModuleDeclaration' || node.tag === 'kInterfaceDeclaration' || node.tag === 'kPackageDeclaration') {
                const startOffset = findFirstLeafStart(node);
                if (Number.isInteger(startOffset) && startOffset < minStart) {
                    minStart = startOffset;
                }
                continue;
            }
            for (const child of node.children || []) {
                stack.push(child);
            }
        }
        if (Number.isFinite(minStart)) {
            return parsed.source.subarray(0, minStart).toString('utf8').split('\n').length - 1;
        }
    }
    for (let i = 0; i < lines.length; i += 1) {
        if (/^\s*(?:module|macromodule|interface|package)\b/.test(lines[i])) {
            return i;
        }
    }
    return lines.length;
}

function findFirstLeafStart(node) {
    if (!node) return null;
    if (Number.isInteger(node.start)) return node.start;
    for (const child of node.children || []) {
        const start = findFirstLeafStart(child);
        if (Number.isInteger(start)) return start;
    }
    return null;
}

function formatHeaderTables(lines, first = 0, last = lines.length - 1, parsed = null) {
    const begin = Math.max(0, Number.isFinite(first) ? Math.trunc(first) : 0);
    const end = Math.min(lines.length - 1, Number.isFinite(last) ? Math.trunc(last) : lines.length - 1);
    const limit = Math.min(lines.length, findHeaderLineLimit(lines, parsed));

    const changes = [];
    const skipped = [];

    let idx = 0;
    while (idx < limit) {
        const parsedRow = parseTableCommentLine(lines[idx]);
        if (!parsedRow) {
            idx += 1;
            continue;
        }
        const rows = [{ line: idx, ...parsedRow }];
        let next = idx + 1;
        while (next < limit) {
            const nextRow = parseTableCommentLine(lines[next]);
            if (!nextRow) break;
            rows.push({ line: next, ...nextRow });
            next += 1;
        }

        const startLine = rows[0].line;
        const endLine = rows[rows.length - 1].line;
        idx = next;

        if (rows.length < 2) {
            continue;
        }
        if (endLine < begin || startLine > end) {
            continue;
        }
        if (startLine < begin || endLine > end) {
            skipped.push({
                kind: 'header_table',
                startLine: startLine + 1,
                endLine: endLine + 1,
                reason: 'selection_partial',
            });
            continue;
        }

        const colCount = rows[0].cells.length;
        if (rows.some((row) => row.cells.length !== colCount) || !isSeparatorRow(rows[1].cells)) {
            skipped.push({
                kind: 'header_table',
                startLine: startLine + 1,
                endLine: endLine + 1,
                reason: 'irregular_table',
            });
            continue;
        }

        const colWidths = Array.from({ length: colCount }, (_, col) => {
            const sepCell = rows[1].cells[col];
            const minWidth = sepCell.startsWith(':') && sepCell.endsWith(':')
                ? 5
                : (sepCell.startsWith(':') || sepCell.endsWith(':'))
                    ? 4
                    : 3;
            let maxWidth = minWidth;
            for (let r = 0; r < rows.length; r += 1) {
                if (isSeparatorRow(rows[r].cells)) continue;
                maxWidth = Math.max(maxWidth, stringDisplayWidth(rows[r].cells[col]));
            }
            return maxWidth;
        });

        for (const row of rows) {
            const isSep = isSeparatorRow(row.cells);
            const formattedCells = row.cells.map((cell, col) => {
                const width = colWidths[col];
                if (isSep) {
                    return formatSeparatorCell(cell, width);
                }
                const pad = Math.max(0, width - stringDisplayWidth(cell));
                return `${cell}${' '.repeat(pad)}`;
            });
            const formattedLine = `${row.indent}// | ${formattedCells.join(' | ')} |`;
            if (formattedLine !== lines[row.line]) {
                changes.push({ line: row.line, text: formattedLine });
            }
        }
    }

    return { changes, skipped };
}

module.exports = {
    charDisplayWidth,
    stringDisplayWidth,
    splitMarkdownTableCells,
    formatHeaderTables,
};

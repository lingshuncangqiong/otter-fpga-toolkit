'use strict';

const INSTANCE_KEYWORDS = new Set([
    'alias', 'always', 'always_comb', 'always_ff', 'always_latch', 'and', 'assert',
    'assign', 'assume', 'automatic', 'before', 'begin', 'bind', 'bins', 'bit', 'break',
    'buf', 'bufif0', 'bufif1', 'byte', 'case', 'casex', 'casez', 'chandle', 'checker',
    'class', 'clocking', 'const', 'constraint', 'continue', 'cover', 'covergroup',
    'coverpoint', 'cross', 'deassign', 'default', 'defparam', 'disable', 'dist', 'do',
    'edge', 'else', 'end', 'endcase', 'endchecker', 'endclass', 'endclocking',
    'endfunction', 'endgenerate', 'endgroup', 'endinterface', 'endmodule', 'endpackage',
    'endprimitive', 'endprogram', 'endproperty', 'endsequence', 'endspecify', 'endtable',
    'endtask', 'enum', 'event', 'expect', 'export', 'extern', 'final', 'for', 'force',
    'foreach', 'forever', 'fork', 'function', 'generate', 'genvar', 'if', 'iff',
    'ignore_bins', 'illegal_bins', 'import', 'initial', 'inout', 'input', 'inside',
    'int', 'integer', 'interface', 'join', 'join_any', 'join_none', 'let', 'local',
    'localparam', 'logic', 'longint', 'modport', 'module', 'nand', 'negedge', 'new',
    'nmos', 'nor', 'not', 'notif0', 'notif1', 'null', 'or', 'output', 'package',
    'packed', 'parameter', 'pmos', 'posedge', 'primitive', 'priority', 'program',
    'property', 'protected', 'pull0', 'pull1', 'pulldown', 'pullup', 'pure', 'rand',
    'randc', 'real', 'realtime', 'ref', 'reg', 'release', 'repeat', 'restrict',
    'return', 'rnmos', 'rpmos', 'rtran', 'rtranif0', 'rtranif1', 'sequence', 'shortint',
    'shortreal', 'signed', 'soft', 'solve', 'specify', 'specparam', 'static', 'string',
    'struct', 'super', 'supply0', 'supply1', 'table', 'tagged', 'task', 'this', 'time',
    'tran', 'tranif0', 'tranif1', 'tri', 'tri0', 'tri1', 'triand', 'trior', 'trireg',
    'type', 'typedef', 'union', 'unique', 'unique0', 'unsigned', 'var', 'virtual',
    'void', 'wait', 'wait_order', 'wand', 'while', 'wire', 'with', 'wor', 'xnor', 'xor'
]);

const PARAMETER_TYPE_WORDS = new Set([
    'integer', 'logic', 'bit', 'int', 'byte', 'shortint', 'longint', 'real',
    'realtime', 'time', 'string', 'signed', 'unsigned', 'reg', 'wire', 'type',
    'shortreal', 'chandle', 'const', 'var'
]);

const PORT_TYPE_WORDS = new Set([
    'wire', 'reg', 'logic', 'bit', 'byte', 'shortint', 'int', 'longint', 'integer',
    'signed', 'unsigned', 'real', 'shortreal', 'realtime', 'time', 'string', 'chandle',
    'struct', 'enum', 'union', 'interface', 'var', 'const', 'tri', 'tri0', 'tri1',
    'wand', 'wor', 'triand', 'trior', 'trireg', 'supply0', 'supply1'
]);

const NON_INSTANCE_PRECEDERS = new Set([
    'typedef', 'function', 'task', 'import', 'export', 'class', 'interface',
    'package', 'module', 'struct', 'enum', 'union', 'bind', 'return', 'new',
    'extern', 'pure', 'virtual'
]);

const COMPILER_DIRECTIVES_TO_MASK = new Set([
    'include', 'ifdef', 'ifndef', 'elsif', 'else', 'endif', 'undef', 'undefineall',
    'timescale', 'default_nettype', 'pragma', 'resetall', 'celldefine',
    'endcelldefine', 'begin_keywords', 'end_keywords', 'line',
    'unconnected_drive', 'nounconnected_drive'
]);

function isIdentifierStart(ch) {
    return !!ch && /[A-Za-z_]/.test(ch);
}

function isIdentifierPart(ch) {
    return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

function skipWhitespace(text, offset, limit = text.length) {
    let cursor = offset;
    while (cursor < limit && /\s/.test(text[cursor])) cursor++;
    return cursor;
}

function skipWhitespaceAndDirectives(text, offset, limit = text.length) {
    let cursor = offset;
    while (cursor < limit) {
        cursor = skipWhitespace(text, cursor, limit);
        if (text[cursor] !== '`') return cursor;
        const lineEnd = text.indexOf('\n', cursor);
        cursor = lineEnd >= 0 && lineEnd < limit ? lineEnd + 1 : limit;
    }
    return cursor;
}

function readIdentifier(text, offset, limit = text.length) {
    if (offset >= limit || !isIdentifierStart(text[offset])) return null;
    let end = offset + 1;
    while (end < limit && isIdentifierPart(text[end])) end++;
    return {name: text.slice(offset, end), start: offset, end};
}

function buildLineStarts(text) {
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') lineStarts.push(i + 1);
    }
    return lineStarts;
}

function offsetToLineCol(lineStarts, offset) {
    const safeOffset = Math.max(0, offset | 0);
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lineStarts[mid] <= safeOffset) low = mid + 1;
        else high = mid - 1;
    }
    const line = Math.max(0, high);
    return {line, col: safeOffset - lineStarts[line]};
}

function compactText(text, maxLen = 160) {
    const single = String(text || '').replace(/\s+/g, ' ').trim();
    if (single.length <= maxLen) return single;
    return single.slice(0, maxLen - 3).trimEnd() + '...';
}

// 注释和字符串替换为空格，但保留长度及换行，便于把解析 offset 映射回原文。
function maskNonCode(text) {
    const chars = text.split('');
    let state = 'code';
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const next = chars[i + 1];
        if (state === 'lineComment') {
            if (ch === '\n') state = 'code';
            else if (ch !== '\r') chars[i] = ' ';
            continue;
        }
        if (state === 'blockComment') {
            if (ch === '*' && next === '/') {
                chars[i] = ' ';
                chars[i + 1] = ' ';
                i++;
                state = 'code';
            } else if (ch !== '\r' && ch !== '\n') {
                chars[i] = ' ';
            }
            continue;
        }
        if (state === 'string') {
            if (ch === '\\' && i + 1 < chars.length) {
                chars[i] = ' ';
                if (chars[i + 1] !== '\r' && chars[i + 1] !== '\n') chars[i + 1] = ' ';
                i++;
            } else if (ch === '"') {
                chars[i] = ' ';
                state = 'code';
            } else if (ch !== '\r' && ch !== '\n') {
                chars[i] = ' ';
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            chars[i] = ' ';
            chars[i + 1] = ' ';
            i++;
            state = 'lineComment';
        } else if (ch === '/' && next === '*') {
            chars[i] = ' ';
            chars[i + 1] = ' ';
            i++;
            state = 'blockComment';
        } else if (ch === '"') {
            chars[i] = ' ';
            state = 'string';
        }
    }
    return chars.join('');
}

// 在 maskNonCode 之前提取 `include 与 `define（跳过注释和字符串内的假指令）。
function scanPreprocessor(text, lineStarts = buildLineStarts(text)) {
    const includes = [];
    const defines = [];
    const macroRanges = [];
    const directiveMaskRanges = [];
    let state = 'code';
    const len = text.length;

    const skipHorizontalSpace = pos => {
        let cur = pos;
        while (cur < len && (text[cur] === ' ' || text[cur] === '\t')) cur++;
        return cur;
    };

    const lineEndAt = pos => {
        let cur = pos;
        while (cur < len && text[cur] !== '\n' && text[cur] !== '\r') cur++;
        return cur;
    };

    for (let i = 0; i < len; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (state === 'lineComment') {
            if (ch === '\n') state = 'code';
            continue;
        }
        if (state === 'blockComment') {
            if (ch === '*' && next === '/') {
                i++;
                state = 'code';
            }
            continue;
        }
        if (state === 'string') {
            if (ch === '\\' && i + 1 < len) {
                i++;
            } else if (ch === '"') {
                state = 'code';
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            i++;
            state = 'lineComment';
            continue;
        }
        if (ch === '/' && next === '*') {
            i++;
            state = 'blockComment';
            continue;
        }
        if (ch === '"') {
            state = 'string';
            continue;
        }
        if (ch !== '`' || (i > 0 && text[i - 1] === '`')) continue;

        const dirIdent = readIdentifier(text, i + 1, len);
        if (!dirIdent) continue;

        if (dirIdent.name === 'include') {
            const wsEnd = skipHorizontalSpace(dirIdent.end);
            if (wsEnd === dirIdent.end && text[wsEnd] !== '"' && text[wsEnd] !== '<') continue;
            const openChar = text[wsEnd];
            if (openChar !== '"' && openChar !== '<') continue;
            const closeChar = openChar === '"' ? '"' : '>';
            const quote = openChar === '"' ? '"' : '<>';
            const pathStart = wsEnd + 1;
            let pathEnd = pathStart;
            while (pathEnd < len && text[pathEnd] !== closeChar && text[pathEnd] !== '\r' && text[pathEnd] !== '\n') {
                pathEnd++;
            }
            if (pathEnd >= len || text[pathEnd] !== closeChar) continue;
            const target = text.slice(pathStart, pathEnd);
            const startPos = offsetToLineCol(lineStarts, i);
            const endOffset = pathEnd + 1;
            const endPos = offsetToLineCol(lineStarts, endOffset);
            const pathStartPos = offsetToLineCol(lineStarts, pathStart);
            const pathEndPos = offsetToLineCol(lineStarts, pathEnd);
            includes.push({
                target,
                quote,
                line: startPos.line,
                startCol: startPos.col,
                endCol: endPos.col,
                pathStartCol: pathStartPos.col,
                pathEndCol: pathEndPos.col,
                offset: i
            });
            directiveMaskRanges.push({start: i, end: endOffset});
            i = pathEnd;
            continue;
        }

        if (dirIdent.name === 'define') {
            const nameStart = skipHorizontalSpace(dirIdent.end);
            if (nameStart === dirIdent.end) continue;
            const macroIdent = readIdentifier(text, nameStart, len);
            if (!macroIdent) continue;
            let params = null;
            let headerEnd = macroIdent.end;
            if (text[macroIdent.end] === '(') {
                const closeParen = findMatching(text, macroIdent.end, '(', ')', len);
                if (closeParen > macroIdent.end) {
                    params = text
                        .slice(macroIdent.end + 1, closeParen)
                        .split(',')
                        .map(p => p.trim())
                        .filter(Boolean);
                    headerEnd = closeParen + 1;
                }
            }

            // 扫描宏体（支持行尾 \ 续行以及宏体内的注释/字符串）
            let cur = headerEnd;
            let endOffset = cur;
            let inMacroBlockComment = false;
            let inMacroString = false;
            while (cur < len) {
                const lineEnd = lineEndAt(cur);
                let continued = false;
                let scan = cur;
                while (scan < lineEnd) {
                    const c = text[scan];
                    const nc = text[scan + 1];
                    if (inMacroBlockComment) {
                        if (c === '*' && nc === '/') {
                            inMacroBlockComment = false;
                            scan += 2;
                        } else {
                            scan++;
                        }
                        continue;
                    }
                    if (inMacroString) {
                        if (c === '\\' && scan + 1 < lineEnd) scan += 2;
                        else if (c === '"') {
                            inMacroString = false;
                            scan++;
                        } else scan++;
                        continue;
                    }
                    if (c === '/' && nc === '/') {
                        break;
                    }
                    if (c === '/' && nc === '*') {
                        inMacroBlockComment = true;
                        scan += 2;
                        continue;
                    }
                    if (c === '"') {
                        inMacroString = true;
                        scan++;
                        continue;
                    }
                    if (c === '\\') {
                        const afterSlash = skipHorizontalSpace(scan + 1);
                        if (afterSlash >= lineEnd) {
                            continued = true;
                            break;
                        }
                    }
                    scan++;
                }
                endOffset = lineEnd;
                if (!continued && !inMacroBlockComment) break;
                cur = lineEnd;
                if (text[cur] === '\r') cur++;
                if (text[cur] === '\n') cur++;
                else break;
            }

            const namePos = offsetToLineCol(lineStarts, macroIdent.start);
            const endPos = offsetToLineCol(lineStarts, endOffset);
            const sigLimit = Math.min(endOffset, lineEndAt(i));
            defines.push({
                name: macroIdent.name,
                kind: 'define',
                params,
                line: namePos.line,
                col: namePos.col,
                endLine: endPos.line,
                signature: compactText(text.slice(i, sigLimit)),
                container: null,
                containerKind: null,
                nameOffset: macroIdent.start,
                offset: i,
                endOffset
            });
            macroRanges.push({start: i, end: endOffset});
            i = endOffset - 1;
            continue;
        }

        if (COMPILER_DIRECTIVES_TO_MASK.has(dirIdent.name)) {
            const end = lineEndAt(i);
            directiveMaskRanges.push({start: i, end});
            i = end - 1;
        }
    }

    return {includes, defines, macroRanges, directiveMaskRanges};
}

function applyMaskRanges(masked, ranges) {
    if (!ranges || !ranges.length) return masked;
    const chars = masked.split('');
    for (const range of ranges) {
        const from = Math.max(0, range.start);
        const to = Math.min(chars.length, range.end);
        for (let i = from; i < to; i++) {
            if (chars[i] !== '\r' && chars[i] !== '\n') chars[i] = ' ';
        }
    }
    return chars.join('');
}

function findMatching(text, openOffset, openChar = '(', closeChar = ')', limit = text.length) {
    if (text[openOffset] !== openChar) return -1;
    let depth = 0;
    for (let i = openOffset; i < limit; i++) {
        if (text[i] === openChar) depth++;
        else if (text[i] === closeChar) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findStatementEnd(text, start, limit = text.length) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = start; i < limit; i++) {
        const ch = text[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) return i;
    }
    return -1;
}

function skipLeadingImports(text, start, limit = text.length) {
    let cursor = skipWhitespaceAndDirectives(text, start, limit);
    while (cursor < limit) {
        const ident = readIdentifier(text, cursor, limit);
        if (!ident || ident.name !== 'import') break;
        const stmtEnd = findStatementEnd(text, ident.end, limit);
        if (stmtEnd < 0) break;
        cursor = skipWhitespaceAndDirectives(text, stmtEnd + 1, limit);
    }
    return cursor;
}

function findModuleHeaderEnd(text, afterNameOffset, limit = text.length) {
    const afterImports = skipLeadingImports(text, afterNameOffset, limit);
    return findStatementEnd(text, afterImports, limit);
}

function splitTopLevelRanges(text, start, end) {
    const ranges = [];
    let segmentStart = start;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = start; i < end; i++) {
        const ch = text[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket--;
        else if (ch === '{') brace++;
        else if (ch === '}') brace--;
        else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
            ranges.push({start: segmentStart, end: i});
            segmentStart = i + 1;
        }
    }
    ranges.push({start: segmentStart, end});
    return ranges;
}

function findTopLevelEquals(text, start, end) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = start; i < end; i++) {
        const ch = text[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket--;
        else if (ch === '{') brace++;
        else if (ch === '}') brace--;
        else if (ch === '=' && text[i + 1] !== '=' && text[i - 1] !== '=' && text[i - 1] !== '!' && text[i - 1] !== '<' && text[i - 1] !== '>' && paren === 0 && bracket === 0 && brace === 0) {
            return i;
        }
    }
    return -1;
}

function trimTrailingDimensions(text, start, end) {
    let cursor = end;
    while (cursor > start && /\s/.test(text[cursor - 1])) cursor--;
    while (cursor > start && text[cursor - 1] === ']') {
        let depth = 1;
        let open = cursor - 2;
        while (open >= start) {
            if (text[open] === ']') depth++;
            else if (text[open] === '[' && --depth === 0) break;
            open--;
        }
        if (open < start) break;
        cursor = open;
        while (cursor > start && /\s/.test(text[cursor - 1])) cursor--;
    }
    return cursor;
}

function lastIdentifier(text, start, end) {
    const equals = findTopLevelEquals(text, start, end);
    let limit = equals >= 0 ? equals : end;
    limit = trimTrailingDimensions(text, start, limit);
    const re = /[A-Za-z_][A-Za-z0-9_$]*/g;
    re.lastIndex = start;
    let match;
    let last = null;
    while ((match = re.exec(text)) && match.index < limit) {
        if (match.index + match[0].length <= limit) {
            last = {name: match[0], start: match.index, end: match.index + match[0].length};
        }
    }
    return last;
}

function stripAttributes(segment) {
    return String(segment || '').replace(/\(\*[\s\S]*?\*\)/g, ' ');
}

function shouldInheritPortDirection(segment) {
    const clean = stripAttributes(segment);
    const eqIndex = findTopLevelEquals(clean, 0, clean.length);
    let lhs = eqIndex >= 0 ? clean.slice(0, eqIndex) : clean;
    const trimmedEnd = trimTrailingDimensions(lhs, 0, lhs.length);
    lhs = lhs.slice(0, trimmedEnd).trim();
    if (!lhs) return false;
    if (lhs.includes('.') || lhs.includes('::')) return false;
    if (/[\[\]()]/.test(lhs)) return false;
    const tokens = lhs.match(/[A-Za-z_][A-Za-z0-9_$]*/g) || [];
    if (tokens.length !== 1) return false;
    return !PORT_TYPE_WORDS.has(tokens[0]);
}

function parsePortDirections(masked, nameEnd, headerEnd) {
    let cursor = skipLeadingImports(masked, nameEnd, headerEnd);
    if (masked[cursor] === '#') {
        cursor = skipWhitespaceAndDirectives(masked, cursor + 1, headerEnd);
        if (masked[cursor] !== '(') return [];
        const parameterClose = findMatching(masked, cursor, '(', ')', headerEnd + 1);
        if (parameterClose < 0) return [];
        cursor = skipWhitespaceAndDirectives(masked, parameterClose + 1, headerEnd);
    }
    if (masked[cursor] !== '(') return [];
    const portClose = findMatching(masked, cursor, '(', ')', headerEnd + 1);
    if (portClose < 0) return [];

    const ports = [];
    let currentDirection = null;
    for (const range of splitTopLevelRanges(masked, cursor + 1, portClose)) {
        const segment = masked.slice(range.start, range.end);
        const cleanSegment = stripAttributes(segment);
        const directionMatch = /\b(input|output|inout|ref)\b/.exec(cleanSegment);
        if (directionMatch) {
            if (directionMatch[1] === 'ref') {
                currentDirection = null;
                continue;
            }
            currentDirection = directionMatch[1];
        } else if (!shouldInheritPortDirection(cleanSegment)) {
            currentDirection = null;
            continue;
        }
        if (!currentDirection) continue;
        const name = lastIdentifier(masked, range.start, range.end);
        if (!name || name.name === currentDirection) continue;
        ports.push({name: name.name, direction: currentDirection, nameOffset: name.start});
    }
    return ports;
}

function parseBodyPortDirections(masked, start, end) {
    const stopPattern = /\b(function|task|always|always_comb|always_ff|always_latch|initial|generate)\b/g;
    stopPattern.lastIndex = start;
    const stopMatch = stopPattern.exec(masked);
    const limit = stopMatch && stopMatch.index < end ? stopMatch.index : end;
    const ports = [];
    const declarationPattern = /\b(input|output|inout)\b/g;
    declarationPattern.lastIndex = start;
    let match;
    while ((match = declarationPattern.exec(masked)) && match.index < limit) {
        const statementEnd = findStatementEnd(masked, match.index + match[0].length, limit);
        if (statementEnd < 0) break;
        for (const range of splitTopLevelRanges(masked, match.index + match[0].length, statementEnd)) {
            const name = lastIdentifier(masked, range.start, range.end);
            if (name) ports.push({name: name.name, direction: match[1], nameOffset: name.start});
        }
        declarationPattern.lastIndex = statementEnd + 1;
    }
    return ports;
}

function parseNamedConnections(masked, openOffset, closeOffset) {
    const connections = [];
    for (const range of splitTopLevelRanges(masked, openOffset + 1, closeOffset)) {
        const cursor = skipWhitespace(masked, range.start, range.end);
        if (cursor >= range.end || masked[cursor] !== '.') continue;
        const dotOffset = cursor;
        if (masked[cursor + 1] === '*') {
            const afterStar = skipWhitespace(masked, cursor + 2, range.end);
            if (afterStar >= range.end) {
                connections.push({
                    portName: '*',
                    implicit: true,
                    wildcard: true,
                    dotOffset,
                    portNameOffset: dotOffset + 1,
                    expressionStart: dotOffset,
                    expressionEnd: dotOffset + 2
                });
            }
            continue;
        }
        const port = readIdentifier(masked, cursor + 1, range.end);
        if (!port) continue;
        const afterPort = skipWhitespace(masked, port.end, range.end);
        if (afterPort < range.end && masked[afterPort] === '(') {
            const expressionClose = findMatching(masked, afterPort, '(', ')', range.end + 1);
            if (expressionClose < 0) continue;
            connections.push({
                portName: port.name,
                implicit: false,
                dotOffset,
                portNameOffset: port.start,
                expressionStart: afterPort + 1,
                expressionEnd: expressionClose
            });
        } else if (afterPort >= range.end) {
            connections.push({
                portName: port.name,
                implicit: true,
                dotOffset,
                portNameOffset: port.start,
                expressionStart: port.start,
                expressionEnd: port.end
            });
        }
    }
    return connections;
}

function isInExcludedSpans(offset, spans) {
    if (!spans || !spans.length) return -1;
    let low = 0;
    let high = spans.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        const span = spans[mid];
        if (offset < span.start) high = mid - 1;
        else if (offset >= span.end) low = mid + 1;
        else return span.end;
    }
    return -1;
}

function mergeSpans(spans) {
    if (!spans.length) return [];
    const sorted = spans.slice().sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [{start: sorted[0].start, end: sorted[0].end}];
    for (let i = 1; i < sorted.length; i++) {
        const prev = merged[merged.length - 1];
        if (sorted[i].start <= prev.end) {
            prev.end = Math.max(prev.end, sorted[i].end);
        } else {
            merged.push({start: sorted[i].start, end: sorted[i].end});
        }
    }
    return merged;
}

function collectNonInstanceSpans(masked, start, end) {
    const spans = [];
    const blockPairs = [
        [/\bfunction\b/g, /\bendfunction\b/g, false],
        [/\btask\b/g, /\bendtask\b/g, false],
        [/\bproperty\b/g, /\bendproperty\b/g, true],
        [/\bsequence\b/g, /\bendsequence\b/g, true],
        [/\bcovergroup\b/g, /\bendgroup\b/g, false],
        [/\bclocking\b/g, /\bendclocking\b/g, false]
    ];
    for (const [openRe, closeRe, requiresDeclName] of blockPairs) {
        openRe.lastIndex = start;
        let m;
        while ((m = openRe.exec(masked)) && m.index < end) {
            const prevWord = previousIdentifierBefore(masked, m.index, start);
            if (prevWord && (prevWord === 'extern' || prevWord === 'import' || prevWord === 'export')) {
                const semi = findStatementEnd(masked, m.index + m[0].length, end);
                if (semi >= 0) {
                    spans.push({start: m.index, end: semi + 1});
                    openRe.lastIndex = semi + 1;
                }
                continue;
            }
            if (requiresDeclName) {
                if (prevWord && /^(assert|assume|cover|restrict|expect)$/.test(prevWord)) continue;
                const afterKw = skipWhitespace(masked, m.index + m[0].length, end);
                if (!readIdentifier(masked, afterKw, end)) continue;
            }
            closeRe.lastIndex = m.index + m[0].length;
            const em = closeRe.exec(masked);
            if (!em || em.index >= end) continue;
            const spanEnd = em.index + em[0].length;
            spans.push({start: m.index, end: spanEnd});
            openRe.lastIndex = spanEnd;
        }
    }
    const stmtRe = /\b(?:typedef|modport|assert|assume|cover|restrict|expect)\b/g;
    stmtRe.lastIndex = start;
    let sm;
    while ((sm = stmtRe.exec(masked)) && sm.index < end) {
        const stmtEnd = findStatementEnd(masked, sm.index + sm[0].length, end);
        if (stmtEnd >= 0 && stmtEnd < end) {
            spans.push({start: sm.index, end: stmtEnd + 1});
            stmtRe.lastIndex = stmtEnd + 1;
        }
    }
    return mergeSpans(spans);
}

function previousIdentifierBefore(text, offset, minOffset = 0) {
    let cursor = offset;
    while (cursor > minOffset && /\s/.test(text[cursor - 1])) cursor--;
    const end = cursor;
    while (cursor > minOffset && isIdentifierPart(text[cursor - 1])) cursor--;
    if (cursor < end && isIdentifierStart(text[cursor])) {
        return text.slice(cursor, end);
    }
    return null;
}

function parseInstances(masked, start, end, excludedSpans = null) {
    const spans = excludedSpans || collectNonInstanceSpans(masked, start, end);
    const instances = [];
    const identifiers = /[A-Za-z_][A-Za-z0-9_$]*/g;
    identifiers.lastIndex = start;
    let match;
    while ((match = identifiers.exec(masked)) && match.index < end) {
        const typeOffset = match.index;
        const skipTo = isInExcludedSpans(typeOffset, spans);
        if (skipTo >= 0) {
            identifiers.lastIndex = skipTo;
            continue;
        }

        const typeName = match[0];
        const previous = masked[typeOffset - 1];
        if (INSTANCE_KEYWORDS.has(typeName) || previous === '.' || previous === '$' || previous === '`' || previous === ':') continue;
        const prevWord = previousIdentifierBefore(masked, typeOffset, start);
        if (prevWord && NON_INSTANCE_PRECEDERS.has(prevWord)) continue;

        let cursor = skipWhitespace(masked, typeOffset + typeName.length, end);
        let parameterConnections = [];
        if (masked[cursor] === '#') {
            cursor = skipWhitespace(masked, cursor + 1, end);
            if (masked[cursor] !== '(') continue;
            const parameterOpen = cursor;
            const parameterClose = findMatching(masked, cursor, '(', ')', end);
            if (parameterClose < 0) continue;
            parameterConnections = parseNamedConnections(masked, parameterOpen, parameterClose);
            cursor = skipWhitespace(masked, parameterClose + 1, end);
        }

        const instanceName = readIdentifier(masked, cursor, end);
        if (!instanceName || INSTANCE_KEYWORDS.has(instanceName.name)) continue;
        cursor = skipWhitespace(masked, instanceName.end, end);
        while (masked[cursor] === '[') {
            const dimensionClose = findMatching(masked, cursor, '[', ']', end);
            if (dimensionClose < 0) break;
            cursor = skipWhitespace(masked, dimensionClose + 1, end);
        }
        if (masked[cursor] !== '(') continue;
        const connectionClose = findMatching(masked, cursor, '(', ')', end);
        if (connectionClose < 0) continue;

        instances.push({
            typeName,
            typeOffset,
            instanceName: instanceName.name,
            instanceNameOffset: instanceName.start,
            parameterConnections,
            connectionOpen: cursor,
            connectionClose,
            connections: parseNamedConnections(masked, cursor, connectionClose)
        });
        identifiers.lastIndex = connectionClose + 1;
    }
    return instances;
}

function parseParameterPortList(masked, rawText, lineStarts, paramOpen, paramClose, container = null, containerKind = null) {
    const parameters = [];
    let currentKind = null;
    for (const range of splitTopLevelRanges(masked, paramOpen + 1, paramClose)) {
        const segment = masked.slice(range.start, range.end);
        const kwMatch = /\b(localparam|parameter)\b/.exec(segment);
        if (kwMatch) currentKind = kwMatch[1];
        if (!currentKind) continue;
        const searchStart = kwMatch ? range.start + kwMatch.index + kwMatch[0].length : range.start;
        const nameObj = lastIdentifier(masked, searchStart, range.end);
        if (!nameObj || PARAMETER_TYPE_WORDS.has(nameObj.name)) continue;
        const pos = offsetToLineCol(lineStarts, nameObj.start);
        const endPos = offsetToLineCol(lineStarts, range.end);
        const sigSource = rawText.slice(range.start, range.end);
        parameters.push({
            name: nameObj.name,
            kind: currentKind,
            nameOffset: nameObj.start,
            line: pos.line,
            col: pos.col,
            endLine: endPos.line,
            signature: compactText(sigSource),
            container,
            containerKind
        });
    }
    return parameters;
}

function parseParameterDeclarations(masked, start, end, options = {}) {
    const rawText = options.rawText || masked;
    const lineStarts = options.lineStarts || buildLineStarts(rawText);
    const container = options.container ?? null;
    const containerKind = options.containerKind ?? null;
    const skipSpans = options.skipSpans || [];
    const parameters = [];
    const keyword = /\b(localparam|parameter)\b/g;
    keyword.lastIndex = start;
    let match;
    while ((match = keyword.exec(masked))) {
        if (match.index >= end) break;
        const skipTo = isInExcludedSpans(match.index, skipSpans);
        if (skipTo >= 0) {
            keyword.lastIndex = skipTo;
            continue;
        }
        const stmtEnd = findStatementEnd(masked, match.index + match[0].length, end);
        const limit = stmtEnd >= 0 && stmtEnd < end ? stmtEnd : end;
        const kind = match[1];
        const ranges = splitTopLevelRanges(masked, match.index + match[0].length, limit);
        const endPos = offsetToLineCol(lineStarts, limit);
        const firstIdent = ranges.length ? lastIdentifier(masked, ranges[0].start, ranges[0].end) : null;
        const sharedPrefix = firstIdent ? rawText.slice(match.index, firstIdent.start).trim() : match[0];
        for (let idx = 0; idx < ranges.length; idx++) {
            const range = ranges[idx];
            const nameObj = lastIdentifier(masked, range.start, range.end);
            if (!nameObj || PARAMETER_TYPE_WORDS.has(nameObj.name)) continue;
            const pos = offsetToLineCol(lineStarts, nameObj.start);
            const eqOffset = findTopLevelEquals(masked, range.start, range.end);
            let sigText;
            if (ranges.length === 1) {
                sigText = rawText.slice(match.index, limit);
                if (eqOffset >= 0 && rawText.slice(eqOffset, limit).length > 120) {
                    sigText = `${rawText.slice(match.index, eqOffset).trim()} = ...`;
                }
            } else {
                const segText = idx === 0
                    ? rawText.slice(match.index, range.end)
                    : `${sharedPrefix} ${rawText.slice(range.start, range.end).trim()}`;
                if (eqOffset >= 0 && rawText.slice(eqOffset, range.end).length > 120) {
                    const lhsRaw = idx === 0
                        ? rawText.slice(match.index, eqOffset).trim()
                        : `${sharedPrefix} ${rawText.slice(range.start, eqOffset).trim()}`;
                    sigText = `${lhsRaw} = ...`;
                } else {
                    sigText = segText;
                }
            }
            parameters.push({
                name: nameObj.name,
                kind,
                nameOffset: nameObj.start,
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(sigText),
                container,
                containerKind
            });
        }
        keyword.lastIndex = limit + 1;
    }
    return parameters;
}

function parseModportsInSpan(masked, rawText, lineStarts, start, end, container) {
    const modports = [];
    const spans = [];
    const modportRe = /\bmodport\b/g;
    modportRe.lastIndex = start;
    let match;
    while ((match = modportRe.exec(masked)) && match.index < end) {
        const stmtEnd = findStatementEnd(masked, match.index + match[0].length, end);
        if (stmtEnd < 0 || stmtEnd >= end) break;
        spans.push({start: match.index, end: stmtEnd + 1});
        let cursor = match.index + match[0].length;
        while (cursor < stmtEnd) {
            cursor = skipWhitespace(masked, cursor, stmtEnd);
            if (masked[cursor] === ',') {
                cursor++;
                continue;
            }
            const ident = readIdentifier(masked, cursor, stmtEnd);
            if (!ident) break;
            cursor = skipWhitespace(masked, ident.end, stmtEnd);
            if (masked[cursor] !== '(') break;
            const closeParen = findMatching(masked, cursor, '(', ')', stmtEnd + 1);
            if (closeParen < 0) break;
            const pos = offsetToLineCol(lineStarts, ident.start);
            const endPos = offsetToLineCol(lineStarts, closeParen);
            modports.push({
                name: ident.name,
                kind: 'modport',
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(`modport ${rawText.slice(ident.start, closeParen + 1)}`),
                container,
                containerKind: 'interface',
                nameOffset: ident.start,
                offset: ident.start,
                endOffset: closeParen + 1
            });
            cursor = closeParen + 1;
        }
        modportRe.lastIndex = stmtEnd + 1;
    }
    return {modports, spans};
}

function parseFunctionsAndTasksInSpan(masked, rawText, lineStarts, start, end, container = null, containerKind = null, modportSpans = []) {
    const functions = [];
    const tasks = [];
    const spans = [];
    const re = /\b(function|task)\b/g;
    re.lastIndex = start;
    let match;
    while ((match = re.exec(masked)) && match.index < end) {
        const skipModport = isInExcludedSpans(match.index, modportSpans);
        if (skipModport >= 0) {
            re.lastIndex = skipModport;
            continue;
        }
        const kind = match[1];
        const prevWord = previousIdentifierBefore(masked, match.index, start);
        const prevWordPos = prevWord ? masked.lastIndexOf(prevWord, match.index) : -1;
        const beforePrevWord = prevWordPos >= 0 ? previousIdentifierBefore(masked, prevWordPos, start) : null;
        const isPrototype = prevWord === 'extern'
            || prevWord === 'import'
            || prevWord === 'export'
            || prevWord === 'pure'
            || (prevWord === 'virtual' && beforePrevWord === 'pure');

        let cursor = match.index + match[0].length;
        let firstDelim = -1;
        let bracket = 0;
        while (cursor < end) {
            const ch = masked[cursor];
            if (ch === '[') bracket++;
            else if (ch === ']') bracket = Math.max(0, bracket - 1);
            else if (bracket === 0 && (ch === '(' || ch === ';')) {
                firstDelim = cursor;
                break;
            }
            cursor++;
        }
        if (firstDelim < 0) break;

        const nameObj = lastIdentifier(masked, match.index + match[0].length, firstDelim);
        let headerSemi = firstDelim;
        if (masked[firstDelim] === '(') {
            const closeParen = findMatching(masked, firstDelim, '(', ')', end);
            if (closeParen < 0) break;
            const semi = findStatementEnd(masked, closeParen + 1, end);
            if (semi < 0) break;
            headerSemi = semi;
        }

        let endOffset = headerSemi + 1;
        if (!isPrototype) {
            const endKw = kind === 'function' ? /\bendfunction\b/g : /\bendtask\b/g;
            endKw.lastIndex = headerSemi + 1;
            const endMatch = endKw.exec(masked);
            if (endMatch && endMatch.index < end) {
                endOffset = endMatch.index + endMatch[0].length;
            }
        }

        if (nameObj && nameObj.name !== 'automatic' && nameObj.name !== 'static' && nameObj.name !== 'void') {
            const pos = offsetToLineCol(lineStarts, nameObj.start);
            const endPos = offsetToLineCol(lineStarts, endOffset - 1);
            const entry = {
                name: nameObj.name,
                kind,
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(rawText.slice(match.index, headerSemi)),
                container,
                containerKind,
                nameOffset: nameObj.start,
                offset: match.index,
                bodyStart: headerSemi + 1,
                endOffset
            };
            if (kind === 'function') functions.push(entry);
            else tasks.push(entry);
        }
        spans.push({start: match.index, end: endOffset});
        re.lastIndex = endOffset;
    }
    return {functions, tasks, spans};
}

function parseTypedefsInSpan(masked, rawText, lineStarts, start, end, container = null, containerKind = null, skipSpans = []) {
    const typedefs = [];
    const enumMembers = [];
    const spans = [];
    const re = /\btypedef\b/g;
    re.lastIndex = start;
    let match;
    while ((match = re.exec(masked)) && match.index < end) {
        const skipTo = isInExcludedSpans(match.index, skipSpans);
        if (skipTo >= 0) {
            re.lastIndex = skipTo;
            continue;
        }
        const stmtEnd = findStatementEnd(masked, match.index + match[0].length, end);
        if (stmtEnd < 0 || stmtEnd >= end) break;
        const nameObj = lastIdentifier(masked, match.index + match[0].length, stmtEnd);
        if (nameObj) {
            const body = masked.slice(match.index + match[0].length, stmtEnd);
            let typeKind = 'type';
            if (/^\s*struct\b/.test(body)) typeKind = 'struct';
            else if (/^\s*enum\b/.test(body)) typeKind = 'enum';
            else if (/^\s*union\b/.test(body)) typeKind = 'union';
            else if (/^\s*(?:class|interface\s+class)\b/.test(body)) typeKind = 'class';

            const members = [];
            const braceOpen = masked.indexOf('{', match.index);
            if (braceOpen >= 0 && braceOpen < stmtEnd) {
                const braceClose = findMatching(masked, braceOpen, '{', '}', stmtEnd);
                if (braceClose > braceOpen) {
                    if (typeKind === 'enum') {
                        for (const mRange of splitTopLevelRanges(masked, braceOpen + 1, braceClose)) {
                            const memberIdent = lastIdentifier(masked, mRange.start, mRange.end);
                            if (!memberIdent) continue;
                            const mPos = offsetToLineCol(lineStarts, memberIdent.start);
                            const mEndPos = offsetToLineCol(lineStarts, mRange.end);
                            const memberEntry = {
                                name: memberIdent.name,
                                kind: 'enum_member',
                                parentType: nameObj.name,
                                line: mPos.line,
                                col: mPos.col,
                                endLine: mEndPos.line,
                                signature: compactText(rawText.slice(mRange.start, mRange.end)),
                                container,
                                containerKind,
                                nameOffset: memberIdent.start,
                                offset: memberIdent.start
                            };
                            members.push(memberEntry);
                            enumMembers.push(memberEntry);
                        }
                    } else if (typeKind === 'struct' || typeKind === 'union') {
                        let cursor = braceOpen + 1;
                        while (cursor < braceClose) {
                            const fieldSemi = findStatementEnd(masked, cursor, braceClose);
                            if (fieldSemi < 0) break;
                            for (const fRange of splitTopLevelRanges(masked, cursor, fieldSemi)) {
                                const fieldIdent = lastIdentifier(masked, fRange.start, fRange.end);
                                if (fieldIdent) members.push({name: fieldIdent.name, nameOffset: fieldIdent.start});
                            }
                            cursor = fieldSemi + 1;
                        }
                    }
                }
            }

            const pos = offsetToLineCol(lineStarts, nameObj.start);
            const endPos = offsetToLineCol(lineStarts, stmtEnd);
            typedefs.push({
                name: nameObj.name,
                kind: 'typedef',
                typeKind,
                members,
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(rawText.slice(match.index, stmtEnd + 1), 160),
                container,
                containerKind,
                nameOffset: nameObj.start,
                offset: match.index,
                endOffset: stmtEnd + 1
            });
        }
        spans.push({start: match.index, end: stmtEnd + 1});
        re.lastIndex = stmtEnd + 1;
    }
    return {typedefs, enumMembers, spans};
}

function parseConstantsInSpan(masked, rawText, lineStarts, start, end, container = null, containerKind = null, skipSpans = []) {
    const constants = [];
    const re = /\bconst\b/g;
    re.lastIndex = start;
    let match;
    while ((match = re.exec(masked)) && match.index < end) {
        const skipTo = isInExcludedSpans(match.index, skipSpans);
        if (skipTo >= 0) {
            re.lastIndex = skipTo;
            continue;
        }
        const stmtEnd = findStatementEnd(masked, match.index + match[0].length, end);
        if (stmtEnd < 0 || stmtEnd >= end) break;
        const endPos = offsetToLineCol(lineStarts, stmtEnd);
        for (const range of splitTopLevelRanges(masked, match.index + match[0].length, stmtEnd)) {
            const nameObj = lastIdentifier(masked, range.start, range.end);
            if (!nameObj || PARAMETER_TYPE_WORDS.has(nameObj.name)) continue;
            const pos = offsetToLineCol(lineStarts, nameObj.start);
            constants.push({
                name: nameObj.name,
                kind: 'constant',
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(rawText.slice(match.index, stmtEnd)),
                container,
                containerKind,
                nameOffset: nameObj.start
            });
        }
        re.lastIndex = stmtEnd + 1;
    }
    return constants;
}

function parsePackages(masked, options = {}) {
    const rawText = options.rawText || masked;
    const lineStarts = options.lineStarts || buildLineStarts(rawText);
    const packages = [];
    const packagePattern = /\bpackage\s+(?:(?:static|automatic)\s+)?([A-Za-z_][A-Za-z0-9_$]*)/g;
    let match;
    while ((match = packagePattern.exec(masked))) {
        const name = match[1];
        const nameOffset = match.index + match[0].lastIndexOf(name);
        const headerEnd = findStatementEnd(masked, nameOffset + name.length);
        const bodyStart = headerEnd >= 0 ? headerEnd + 1 : nameOffset + name.length;
        const endPattern = /\bendpackage\b/g;
        endPattern.lastIndex = bodyStart;
        const endMatch = endPattern.exec(masked);
        const endOffset = endMatch ? endMatch.index + endMatch[0].length : masked.length;
        const bodyEnd = endMatch ? endMatch.index : masked.length;

        const fnTask = parseFunctionsAndTasksInSpan(masked, rawText, lineStarts, bodyStart, bodyEnd, name, 'package');
        const skipSpans = mergeSpans(fnTask.spans);
        const parameters = parseParameterDeclarations(masked, bodyStart, bodyEnd, {
            rawText,
            lineStarts,
            container: name,
            containerKind: 'package',
            skipSpans
        });
        const typedefInfo = parseTypedefsInSpan(masked, rawText, lineStarts, bodyStart, bodyEnd, name, 'package', skipSpans);
        const constants = parseConstantsInSpan(masked, rawText, lineStarts, bodyStart, bodyEnd, name, 'package', skipSpans);
        const symbols = [
            ...parameters,
            ...typedefInfo.typedefs,
            ...typedefInfo.enumMembers,
            ...fnTask.functions,
            ...fnTask.tasks,
            ...constants
        ].sort((a, b) => (a.nameOffset ?? 0) - (b.nameOffset ?? 0));

        const pos = offsetToLineCol(lineStarts, nameOffset);
        const endPos = offsetToLineCol(lineStarts, endOffset - 1);
        packages.push({
            name,
            nameOffset,
            offset: match.index,
            endOffset,
            line: pos.line,
            col: pos.col,
            endLine: endPos.line,
            parameters,
            typedefs: typedefInfo.typedefs,
            enumMembers: typedefInfo.enumMembers,
            functions: fnTask.functions,
            tasks: fnTask.tasks,
            constants,
            symbols
        });
        packagePattern.lastIndex = endOffset;
    }
    return packages;
}

function parseInterfaces(masked, options = {}) {
    const rawText = options.rawText || masked;
    const lineStarts = options.lineStarts || buildLineStarts(rawText);
    const excludeSpans = options.excludeSpans || [];
    const interfaces = [];
    const interfacePattern = /\binterface\s+(?:(?:static|automatic)\s+)?([A-Za-z_][A-Za-z0-9_$]*)/g;
    let match;
    while ((match = interfacePattern.exec(masked))) {
        const skipTo = isInExcludedSpans(match.index, excludeSpans);
        if (skipTo >= 0) {
            interfacePattern.lastIndex = skipTo;
            continue;
        }
        const prevWord = previousIdentifierBefore(masked, match.index, 0);
        if (prevWord === 'virtual' || prevWord === 'extern' || prevWord === 'typedef') continue;
        const name = match[1];
        if (name === 'class') continue;
        const nameOffset = match.index + match[0].lastIndexOf(name);
        const afterName = skipLeadingImports(masked, nameOffset + name.length);
        const nextChar = masked[afterName];
        if (nextChar !== '#' && nextChar !== '(' && nextChar !== ';') continue;
        const headerEnd = findModuleHeaderEnd(masked, nameOffset + name.length);
        if (headerEnd < 0) break;

        const endPattern = /\bendinterface\b/g;
        endPattern.lastIndex = headerEnd + 1;
        const endMatch = endPattern.exec(masked);
        const endOffset = endMatch ? endMatch.index + endMatch[0].length : masked.length;
        const bodyEnd = endMatch ? endMatch.index : masked.length;

        let ports = parsePortDirections(masked, nameOffset + name.length, headerEnd);
        if (!ports.length) ports = parseBodyPortDirections(masked, headerEnd + 1, bodyEnd);

        let headerParams = [];
        const afterImports = skipLeadingImports(masked, nameOffset + name.length, headerEnd);
        if (masked[afterImports] === '#') {
            const pOpen = skipWhitespaceAndDirectives(masked, afterImports + 1, headerEnd);
            if (masked[pOpen] === '(') {
                const pClose = findMatching(masked, pOpen, '(', ')', headerEnd + 1);
                if (pClose > pOpen) {
                    headerParams = parseParameterPortList(masked, rawText, lineStarts, pOpen, pClose, name, 'interface');
                }
            }
        }

        const modportInfo = parseModportsInSpan(masked, rawText, lineStarts, headerEnd + 1, bodyEnd, name);
        const fnTask = parseFunctionsAndTasksInSpan(masked, rawText, lineStarts, headerEnd + 1, bodyEnd, name, 'interface', modportInfo.spans);
        const skipSpans = mergeSpans([...fnTask.spans, ...modportInfo.spans]);
        const bodyParams = parseParameterDeclarations(masked, headerEnd + 1, bodyEnd, {
            rawText,
            lineStarts,
            container: name,
            containerKind: 'interface',
            skipSpans
        });
        const typedefInfo = parseTypedefsInSpan(masked, rawText, lineStarts, headerEnd + 1, bodyEnd, name, 'interface', skipSpans);

        const pos = offsetToLineCol(lineStarts, nameOffset);
        const endPos = offsetToLineCol(lineStarts, endOffset - 1);
        const symbols = [
            ...headerParams,
            ...bodyParams,
            ...typedefInfo.typedefs,
            ...typedefInfo.enumMembers,
            ...modportInfo.modports,
            ...fnTask.functions,
            ...fnTask.tasks
        ].sort((a, b) => (a.nameOffset ?? 0) - (b.nameOffset ?? 0));

        interfaces.push({
            name,
            nameOffset,
            offset: match.index,
            headerEnd,
            endOffset,
            line: pos.line,
            col: pos.col,
            endLine: endPos.line,
            ports,
            parameters: [...headerParams, ...bodyParams],
            modports: modportInfo.modports,
            typedefs: typedefInfo.typedefs,
            enumMembers: typedefInfo.enumMembers,
            functions: fnTask.functions,
            tasks: fnTask.tasks,
            symbols
        });
        interfacePattern.lastIndex = endOffset;
    }
    return interfaces;
}

function parseImports(masked, lineStarts = null) {
    const imports = [];
    const importPattern = /\bimport\s+([A-Za-z_][A-Za-z0-9_$]*)\s*::\s*(\*|[A-Za-z_][A-Za-z0-9_$]*)/g;
    let match;
    while ((match = importPattern.exec(masked))) {
        const packageOffset = match.index + match[0].indexOf(match[1]);
        const symbolOffset = match.index + match[0].lastIndexOf(match[2]);
        const entry = {
            packageName: match[1],
            symbol: match[2],
            packageOffset,
            symbolOffset
        };
        if (lineStarts) {
            const pos = offsetToLineCol(lineStarts, packageOffset);
            entry.line = pos.line;
            entry.col = pos.col;
        }
        imports.push(entry);
    }
    return imports;
}

function qualifiedNameAtOffset(text, offset) {
    if (offset < 0 || offset >= text.length) return null;
    let start = offset;
    let end = offset;
    if (!isIdentifierPart(text[offset])) {
        if (offset > 0 && isIdentifierPart(text[offset - 1])) start = offset - 1;
        else return null;
    }
    while (start > 0 && isIdentifierPart(text[start - 1])) start--;
    while (end < text.length && isIdentifierPart(text[end])) end++;
    const symbolName = text.slice(start, end);
    if (!symbolName || !isIdentifierStart(symbolName[0])) return null;

    let cursor = start;
    while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
    if (cursor >= 2 && text[cursor - 1] === ':' && text[cursor - 2] === ':') {
        cursor -= 2;
        while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
        let pkgEnd = cursor;
        while (cursor > 0 && isIdentifierPart(text[cursor - 1])) cursor--;
        const packageName = text.slice(cursor, pkgEnd);
        if (packageName && isIdentifierStart(packageName[0])) {
            return {packageName, symbolName, symbolOffset: start};
        }
    }
    return {packageName: null, symbolName, symbolOffset: start};
}

function complementSpans(totalLen, coveredSpans) {
    const merged = mergeSpans(coveredSpans);
    const gaps = [];
    let cursor = 0;
    for (const span of merged) {
        if (cursor < span.start) gaps.push({start: cursor, end: span.start});
        cursor = Math.max(cursor, span.end);
    }
    if (cursor < totalLen) gaps.push({start: cursor, end: totalLen});
    return gaps;
}

function assignContainerToDefines(defines, containers) {
    for (const def of defines) {
        for (const c of containers) {
            if (def.offset >= c.start && def.offset <= c.end) {
                def.container = c.name;
                def.containerKind = c.kind;
                break;
            }
        }
    }
}

function parseRtlDocument(text) {
    const source = String(text || '');
    const lineStarts = buildLineStarts(source);
    const pre = scanPreprocessor(source, lineStarts);
    const masked = maskNonCode(source);
    const declMasked = applyMaskRanges(masked, [...pre.macroRanges, ...pre.directiveMaskRanges]);

    const packages = parsePackages(declMasked, {rawText: source, lineStarts});
    const imports = parseImports(declMasked, lineStarts);
    const modules = [];
    const symbols = [];

    const modulePattern = /\bmodule\s+(?:(?:automatic|static)\s+)?([A-Za-z_][A-Za-z0-9_$]*)/g;
    let match;
    while ((match = modulePattern.exec(declMasked))) {
        const prevWord = previousIdentifierBefore(declMasked, match.index, 0);
        if (prevWord === 'extern') continue;
        const name = match[1];
        const nameOffset = match.index + match[0].lastIndexOf(name);
        const headerEnd = findModuleHeaderEnd(declMasked, nameOffset + name.length);
        if (headerEnd < 0) break;
        const endPattern = /\bendmodule\b/g;
        endPattern.lastIndex = headerEnd + 1;
        const endMatch = endPattern.exec(declMasked);
        const endOffset = endMatch ? endMatch.index + endMatch[0].length : declMasked.length;
        const bodyEnd = endMatch ? endMatch.index : declMasked.length;

        const fnTask = parseFunctionsAndTasksInSpan(declMasked, source, lineStarts, headerEnd + 1, bodyEnd, name, 'module');
        const bodyExcludes = collectNonInstanceSpans(declMasked, headerEnd + 1, bodyEnd);
        const instances = parseInstances(declMasked, headerEnd + 1, bodyEnd, bodyExcludes);
        let ports = parsePortDirections(declMasked, nameOffset + name.length, headerEnd);
        if (!ports.length) ports = parseBodyPortDirections(declMasked, headerEnd + 1, bodyEnd);

        let headerParams = [];
        const afterImports = skipLeadingImports(declMasked, nameOffset + name.length, headerEnd);
        if (declMasked[afterImports] === '#') {
            const pOpen = skipWhitespaceAndDirectives(declMasked, afterImports + 1, headerEnd);
            if (declMasked[pOpen] === '(') {
                const pClose = findMatching(declMasked, pOpen, '(', ')', headerEnd + 1);
                if (pClose > pOpen) {
                    headerParams = parseParameterPortList(declMasked, source, lineStarts, pOpen, pClose, name, 'module');
                }
            }
        }
        const skipSpans = mergeSpans(fnTask.spans);
        const bodyParams = parseParameterDeclarations(declMasked, headerEnd + 1, bodyEnd, {
            rawText: source,
            lineStarts,
            container: name,
            containerKind: 'module',
            skipSpans
        });
        const typedefInfo = parseTypedefsInSpan(declMasked, source, lineStarts, headerEnd + 1, bodyEnd, name, 'module', skipSpans);

        const pos = offsetToLineCol(lineStarts, nameOffset);
        const endPos = offsetToLineCol(lineStarts, endOffset - 1);
        const modEntry = {
            name,
            nameOffset,
            offset: match.index,
            headerEnd,
            endOffset,
            line: pos.line,
            col: pos.col,
            endLine: endPos.line,
            ports,
            parameters: [...headerParams, ...bodyParams],
            instances
        };
        modules.push(modEntry);
        symbols.push(
            {
                name,
                kind: 'module',
                line: pos.line,
                col: pos.col,
                endLine: endPos.line,
                signature: compactText(source.slice(match.index, headerEnd + 1), 160),
                container: null,
                containerKind: null,
                nameOffset,
                offset: match.index,
                endOffset
            },
            ...headerParams,
            ...bodyParams,
            ...typedefInfo.typedefs,
            ...typedefInfo.enumMembers,
            ...fnTask.functions,
            ...fnTask.tasks
        );
        modulePattern.lastIndex = endOffset;
    }

    const moduleAndPkgSpans = [
        ...modules.map(m => ({start: m.offset, end: m.endOffset})),
        ...packages.map(p => ({start: p.offset, end: p.endOffset}))
    ];
    const interfaces = parseInterfaces(declMasked, {
        rawText: source,
        lineStarts,
        excludeSpans: mergeSpans(moduleAndPkgSpans)
    });

    for (const pkg of packages) {
        symbols.push(
            {
                name: pkg.name,
                kind: 'package',
                line: pkg.line,
                col: pkg.col,
                endLine: pkg.endLine,
                signature: `package ${pkg.name}`,
                container: null,
                containerKind: null,
                nameOffset: pkg.nameOffset,
                offset: pkg.offset,
                endOffset: pkg.endOffset
            },
            ...pkg.symbols
        );
    }

    for (const iface of interfaces) {
        symbols.push(
            {
                name: iface.name,
                kind: 'interface',
                line: iface.line,
                col: iface.col,
                endLine: iface.endLine,
                signature: compactText(source.slice(iface.offset, iface.headerEnd + 1), 160),
                container: null,
                containerKind: null,
                nameOffset: iface.nameOffset,
                offset: iface.offset,
                endOffset: iface.endOffset
            },
            ...iface.symbols
        );
    }

    const allContainerSpans = [
        ...modules.map(m => ({start: m.offset, end: m.endOffset, name: m.name, kind: 'module'})),
        ...packages.map(p => ({start: p.offset, end: p.endOffset, name: p.name, kind: 'package'})),
        ...interfaces.map(i => ({start: i.offset, end: i.endOffset, name: i.name, kind: 'interface'}))
    ];
    assignContainerToDefines(pre.defines, allContainerSpans);
    symbols.push(...pre.defines);

    // 顶层 / .svh / .vh 全局作用域符号（无 module/package/interface 包裹）
    for (const gap of complementSpans(declMasked.length, allContainerSpans)) {
        const fnTask = parseFunctionsAndTasksInSpan(declMasked, source, lineStarts, gap.start, gap.end, null, null);
        const skipSpans = mergeSpans(fnTask.spans);
        const params = parseParameterDeclarations(declMasked, gap.start, gap.end, {
            rawText: source,
            lineStarts,
            container: null,
            containerKind: null,
            skipSpans
        });
        const typedefInfo = parseTypedefsInSpan(declMasked, source, lineStarts, gap.start, gap.end, null, null, skipSpans);
        const constants = parseConstantsInSpan(declMasked, source, lineStarts, gap.start, gap.end, null, null, skipSpans);
        symbols.push(
            ...params,
            ...typedefInfo.typedefs,
            ...typedefInfo.enumMembers,
            ...fnTask.functions,
            ...fnTask.tasks,
            ...constants
        );
    }

    symbols.sort((a, b) => (a.nameOffset ?? a.offset ?? 0) - (b.nameOffset ?? b.offset ?? 0));

    return {
        modules,
        packages,
        interfaces,
        imports,
        includes: pre.includes,
        symbols
    };
}

function findModuleReferenceAtOffset(structure, offset) {
    for (const moduleInfo of structure.modules) {
        for (const instance of moduleInfo.instances) {
            const inType = offset >= instance.typeOffset && offset <= instance.typeOffset + instance.typeName.length;
            const inInstance = offset >= instance.instanceNameOffset && offset <= instance.instanceNameOffset + instance.instanceName.length;
            if (inType || inInstance) return instance;
        }
    }
    return null;
}

module.exports = {
    INSTANCE_KEYWORDS,
    findMatching,
    findModuleReferenceAtOffset,
    maskNonCode,
    parseRtlDocument,
    parseImports,
    parseInterfaces,
    parsePackages,
    qualifiedNameAtOffset,
    scanPreprocessor,
    splitTopLevelRanges
};

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
    findMatching,
    maskNonCode,
    parseRtlDocument,
    scanPreprocessor,
    splitTopLevelRanges
} = require('../rtl/rtl-parser');

const PROFILES = ['portable', 'vivado', 'efinity', 'gowin'];
const SV_SUBSET_PROFILES = new Set(['portable', 'efinity', 'gowin']);
const MAX_DIAGNOSTICS = 200;

const CHECKER_NOT_COVERED = [
    'macro-expanded logic inside `include',
    'multi-file cross-module binding',
    'vendor-specific primitive IP attributes',
    'full synthesis, elaboration, and timing'
];

function buildLineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') starts.push(i + 1);
    }
    return starts;
}

function offsetToLineCol1Based(lineStarts, offset) {
    const safeOffset = Math.max(0, offset | 0);
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lineStarts[mid] <= safeOffset) low = mid + 1;
        else high = mid - 1;
    }
    const line = Math.max(0, high);
    return {line: line + 1, column: safeOffset - lineStarts[line] + 1};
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

function makeSnippet(rawLines, line1Based) {
    const raw = rawLines[line1Based - 1] || '';
    const trimmed = raw.trim();
    return trimmed.length > 72 ? `${trimmed.slice(0, 69)}...` : trimmed;
}

function extractIdentifiersOutsideBrackets(segment) {
    const names = new Set();
    let bracketDepth = 0;
    let i = 0;
    while (i < segment.length) {
        const ch = segment[i];
        if (ch === '[') {
            bracketDepth++;
            i++;
            continue;
        }
        if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
            i++;
            continue;
        }
        if (bracketDepth === 0 && /[A-Za-z_]/.test(ch)) {
            let end = i + 1;
            while (end < segment.length && /[A-Za-z0-9_$]/.test(segment[end])) end++;
            names.add(segment.slice(i, end));
            i = end;
            continue;
        }
        i++;
    }
    return names;
}

function findTopLevelAssignEq(text, start, end) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = start; i < end; i++) {
        const ch = text[i];
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (
            ch === '='
            && text[i + 1] !== '='
            && text[i - 1] !== '='
            && text[i - 1] !== '!'
            && text[i - 1] !== '<'
            && text[i - 1] !== '>'
            && paren === 0
            && bracket === 0
            && brace === 0
        ) {
            return i;
        }
    }
    return -1;
}

function collectAnsiPortInitializers(masked, mod, driven) {
    if (!mod || mod.offset == null || mod.headerEnd == null || !(mod.ports || []).length) return;
    let pos = mod.nameOffset != null && mod.name ? mod.nameOffset + mod.name.length : mod.offset;
    let portOpen = -1;
    let portClose = -1;
    while (pos < mod.headerEnd) {
        const ch = masked[pos];
        if (ch === '#') {
            pos++;
            while (pos < mod.headerEnd && /\s/.test(masked[pos])) pos++;
            if (masked[pos] === '(') {
                const paramClose = findMatching(masked, pos, '(', ')', mod.headerEnd);
                if (paramClose > pos) {
                    pos = paramClose + 1;
                    continue;
                }
            }
            continue;
        }
        if (ch === '(' && masked[pos + 1] === '*') {
            const attrClose = masked.indexOf('*)', pos + 2);
            if (attrClose > pos && attrClose < mod.headerEnd) {
                pos = attrClose + 2;
                continue;
            }
        }
        if (ch === '(') {
            const closeP = findMatching(masked, pos, '(', ')', mod.headerEnd);
            if (closeP > pos) {
                portOpen = pos;
                portClose = closeP;
            }
            break;
        }
        pos++;
    }
    if (portOpen < 0 || portClose <= portOpen) return;

    const portByName = new Map(mod.ports.map(p => [p.name, p]));
    for (const seg of splitTopLevelRanges(masked, portOpen + 1, portClose)) {
        const eqIdx = findTopLevelAssignEq(masked, seg.start, seg.end);
        if (eqIdx < 0) continue;
        let matched = false;
        for (const port of mod.ports) {
            if (port.nameOffset != null && port.nameOffset >= seg.start && port.nameOffset < eqIdx) {
                driven.add(port.name);
                matched = true;
            }
        }
        if (!matched) {
            const beforeEq = masked.slice(seg.start, eqIdx).replace(/(?:\[[^\]]*\]\s*)+$/, '').trimEnd();
            const idMatch = /([A-Za-z_][A-Za-z0-9_$]*)$/.exec(beforeEq);
            if (idMatch && portByName.has(idMatch[1])) {
                driven.add(idMatch[1]);
            }
        }
    }
}

function collectAssignedAndConnectedIdentifiers(masked, mod, structure) {
    const driven = new Set();
    let hasWildcard = false;
    collectAnsiPortInitializers(masked, mod, driven);

    for (const inst of mod.instances || []) {
        if ((inst.connections || []).some(conn => conn.wildcard)) {
            hasWildcard = true;
            break;
        }
        if (inst.connectionOpen != null && inst.connectionClose != null && inst.connectionClose > inst.connectionOpen) {
            const connBody = masked.slice(inst.connectionOpen + 1, inst.connectionClose);
            const idRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\b/g;
            let m;
            while ((m = idRe.exec(connBody))) {
                driven.add(m[1]);
            }
        }
    }
    if (hasWildcard) return {driven, skipModule: true};

    const functionSpans = (structure.symbols || [])
        .filter(sym => sym.kind === 'function' && sym.container === mod.name && sym.offset != null && sym.endOffset != null)
        .map(sym => ({start: sym.offset, end: sym.endOffset}));

    const taskNames = new Set(
        (structure.symbols || [])
            .filter(sym => sym.kind === 'task' && sym.container === mod.name)
            .map(sym => sym.name)
    );

    const bodyStart = mod.headerEnd + 1;
    const bodyEnd = mod.endOffset;
    const isInsideFunction = pos => functionSpans.some(span => pos >= span.start && pos < span.end);

    let stmtStart = bodyStart;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let skipToSemicolon = false;

    const CONTROL_HEADER_KEYWORDS = new Set(['if', 'for', 'while', 'repeat', 'foreach', 'case', 'casex', 'casez', 'always', 'always_ff', 'always_comb', 'always_latch', 'wait']);
    const DECL_SKIP_KEYWORDS = new Set(['parameter', 'localparam', 'typedef']);

    const flushLhsRange = (from, to) => {
        const rawLhs = masked.slice(from, to).trim();
        if (!rawLhs) return;
        const firstWord = /^([A-Za-z_][A-Za-z0-9_$]*)\b/.exec(rawLhs);
        if (firstWord && DECL_SKIP_KEYWORDS.has(firstWord[1])) return;
        for (const id of extractIdentifiersOutsideBrackets(rawLhs)) {
            driven.add(id);
        }
    };
    const flushLhs = lhsEnd => flushLhsRange(stmtStart, lhsEnd);

    for (let i = bodyStart; i < bodyEnd; i++) {
        if (isInsideFunction(i)) {
            const fn = functionSpans.find(span => i >= span.start && i < span.end);
            if (fn) {
                i = fn.end - 1;
                stmtStart = fn.end;
                parenDepth = 0;
                bracketDepth = 0;
                braceDepth = 0;
                skipToSemicolon = false;
                continue;
            }
        }
        const ch = masked[i];
        if (skipToSemicolon) {
            if (ch === ';') {
                skipToSemicolon = false;
                stmtStart = i + 1;
                parenDepth = 0;
                bracketDepth = 0;
                braceDepth = 0;
            }
            continue;
        }

        if (ch === '(') {
            if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && taskNames.size > 0) {
                const beforeParen = masked.slice(stmtStart, i).trim();
                const callMatch = /^([A-Za-z_][A-Za-z0-9_$]*)$/.exec(beforeParen);
                if (callMatch && taskNames.has(callMatch[1])) {
                    const closeP = findMatching(masked, i, '(', ')', bodyEnd);
                    if (closeP > i) {
                        const argBody = masked.slice(i + 1, closeP);
                        const idRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\b/g;
                        let am;
                        while ((am = idRe.exec(argBody))) driven.add(am[1]);
                        i = closeP;
                        continue;
                    }
                }
            }
            parenDepth++;
            continue;
        }
        if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                const headerSegment = masked.slice(stmtStart, i).trimStart();
                const strippedHeader = headerSegment.replace(/^(?:(?:unique|unique0|priority)\s+)+/, '');
                const headerKw = /^([A-Za-z_][A-Za-z0-9_$]*)\b/.exec(strippedHeader);
                if ((headerKw && CONTROL_HEADER_KEYWORDS.has(headerKw[1])) || headerSegment.startsWith('@')) {
                    stmtStart = i + 1;
                }
            }
            continue;
        }
        if (ch === '[') {
            bracketDepth++;
            continue;
        }
        if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
            continue;
        }
        if (ch === '{') {
            braceDepth++;
            continue;
        }
        if (ch === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
            continue;
        }

        if (parenDepth > 0 || bracketDepth > 0 || braceDepth > 0) continue;

        if (ch === ';') {
            stmtStart = i + 1;
            continue;
        }
        if (ch === ':' && masked[i + 1] !== ':' && masked[i - 1] !== ':') {
            stmtStart = i + 1;
            continue;
        }

        if (/[A-Za-z_]/.test(ch) && (i === bodyStart || !/[A-Za-z0-9_$]/.test(masked[i - 1]))) {
            let wEnd = i + 1;
            while (wEnd < bodyEnd && /[A-Za-z0-9_$]/.test(masked[wEnd])) wEnd++;
            const word = masked.slice(i, wEnd);
            if (word === 'begin' || word === 'end' || word === 'else' || word === 'fork' || word === 'join' || word === 'join_any' || word === 'join_none' || word === 'endmodule') {
                let nextPos = wEnd;
                while (nextPos < bodyEnd && /[ \t]/.test(masked[nextPos])) nextPos++;
                if (masked[nextPos] === ':' && masked[nextPos + 1] !== ':') {
                    nextPos++;
                    while (nextPos < bodyEnd && /[ \t]/.test(masked[nextPos])) nextPos++;
                    while (nextPos < bodyEnd && /[A-Za-z0-9_$]/.test(masked[nextPos])) nextPos++;
                }
                stmtStart = nextPos;
                i = nextPos - 1;
                continue;
            }
            if (word === 'assign' || word === 'force' || word === 'alias') {
                stmtStart = wEnd;
                i = wEnd - 1;
                continue;
            }
            i = wEnd - 1;
            continue;
        }

        // Increment / decrement statement (o_cnt++, ++o_cnt, o_cnt--, --o_cnt)
        if ((ch === '+' && masked[i + 1] === '+') || (ch === '-' && masked[i + 1] === '-')) {
            if (masked.slice(stmtStart, i).trim()) {
                flushLhs(i);
            } else {
                let semi = i + 2;
                while (semi < bodyEnd && masked[semi] !== ';') semi++;
                flushLhsRange(i + 2, semi);
            }
            skipToSemicolon = true;
            i++;
            continue;
        }

        // Non-blocking assignment <= (exclude shift-assign <<= / <<<= where prev char is <)
        if (ch === '<' && masked[i - 1] !== '<' && masked[i + 1] === '=' && masked[i + 2] !== '=') {
            flushLhs(i);
            skipToSemicolon = true;
            i++;
            continue;
        }

        // Blocking / continuous / compound assignment (=, +=, <<=, >>>=, etc.) excluding ==, !=, ===, !==, >=, <=
        if (ch === '=' && masked[i + 1] !== '=') {
            const prev = masked[i - 1];
            const isShiftAssign = (prev === '<' || prev === '>') && masked[i - 2] === prev;
            if (!isShiftAssign && (prev === '!' || prev === '>' || prev === '<' || prev === '=')) continue;
            let lhsCut = i;
            if (isShiftAssign) {
                lhsCut = masked[i - 3] === prev ? i - 3 : i - 2;
            } else if (/[+\-*/%&|^]/.test(prev)) {
                lhsCut = i - 1;
            }
            flushLhs(lhsCut);
            skipToSemicolon = true;
        }
    }

    return {driven, skipModule: false};
}

const CONDITIONAL_RE = /`(ifdef|ifndef|elsif|else|endif)\b/g;
const DECL_START = new Set([
    'wire', 'reg', 'logic', 'bit', 'byte', 'int', 'integer', 'shortint', 'longint', 'real', 'realtime', 'time',
    'genvar', 'tri', 'tri0', 'tri1', 'triand', 'trior', 'trireg', 'wand', 'wor', 'uwire', 'supply0', 'supply1',
    'var', 'localparam', 'parameter', 'input', 'output', 'inout'
]);
const DECL_TYPE_WORDS = new Set([...DECL_START, 'signed', 'unsigned', 'vectored', 'scalared', 'automatic', 'const']);
const PORT_WORDS = new Set(['input', 'output', 'inout']);
const SCOPE_OPEN = new Set(['begin', 'fork', 'function', 'task', 'case', 'casex', 'casez', 'randcase', 'specify', 'property', 'sequence', 'clocking', 'covergroup']);
const SCOPE_CLOSE = new Set(['end', 'join', 'join_any', 'join_none', 'endfunction', 'endtask', 'endcase', 'endspecify', 'endproperty', 'endsequence', 'endclocking', 'endgroup']);
const isIdentStart = ch => /[A-Za-z_]/.test(ch || '');
const isIdentChar = ch => /[A-Za-z0-9_$]/.test(ch || '');

function findDefineSpans(masked) {
    const spans = [];
    const re = /`define\b/g;
    let m;
    while ((m = re.exec(masked))) {
        let end = m.index;
        for (;;) {
            const eol = masked.indexOf('\n', end);
            if (eol < 0) {
                end = masked.length;
                break;
            }
            const lineText = masked.slice(end, eol).replace(/[\s]+$/, '');
            end = eol + 1;
            if (!lineText.endsWith('\\')) break;
        }
        spans.push({start: m.index, end});
        re.lastIndex = end;
    }
    return spans;
}

// Balance `ifdef/`ifndef/`elsif/`else/`endif and expose each offset's branch path for exclusivity tests.
function analyzeConditionals(masked, report) {
    const defineSpans = findDefineSpans(masked);
    const events = [];
    const directiveRanges = [];
    const stack = [];
    let groupSeq = 0;
    let balanced = true;
    let m;
    CONDITIONAL_RE.lastIndex = 0;
    while ((m = CONDITIONAL_RE.exec(masked))) {
        if (m.index > 0 && (masked[m.index - 1] === '`' || isIdentChar(masked[m.index - 1]))) continue;
        if (defineSpans.some(span => m.index >= span.start && m.index < span.end)) continue;
        const kind = m[1];
        let end = m.index + m[0].length;
        if (kind !== 'else' && kind !== 'endif') {
            const nameMatch = /^[ \t]+[A-Za-z_][A-Za-z0-9_$]*/.exec(masked.slice(end, end + 256));
            if (nameMatch) end += nameMatch[0].length;
            else {
                balanced = false;
                report(m.index, `\`${kind} is missing its macro name`);
            }
        }
        directiveRanges.push({start: m.index, end});
        if (kind === 'ifdef' || kind === 'ifndef') {
            stack.push({id: ++groupSeq, branch: 0, kind, offset: m.index, sawElse: false});
        } else if (!stack.length) {
            balanced = false;
            report(m.index, `\`${kind} has no matching \`ifdef/\`ifndef`);
            continue;
        } else if (kind === 'endif') {
            stack.pop();
        } else {
            const top = stack[stack.length - 1];
            if (top.sawElse) {
                balanced = false;
                report(m.index, `\`${kind} follows \`else in the same \`${top.kind} block`);
            }
            if (kind === 'else') top.sawElse = true;
            top.branch++;
        }
        events.push({offset: end, path: stack.map(frame => [frame.id, frame.branch])});
    }
    for (const frame of stack) {
        balanced = false;
        report(frame.offset, `\`${frame.kind} is never closed by \`endif (reaches end of file)`);
    }
    const pathAt = offset => {
        let low = 0;
        let high = events.length - 1;
        let found = -1;
        while (low <= high) {
            const mid = (low + high) >> 1;
            if (events[mid].offset <= offset) {
                found = mid;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return found < 0 ? [] : events[found].path;
    };
    return {balanced, directiveRanges, pathAt};
}

// Conflict only when one branch path encloses the other; sibling `ifdef groups are assumed to be mutually exclusive configs.
function branchesMayCoexist(pathA, pathB) {
    const [shorter, longer] = pathA.length <= pathB.length ? [pathA, pathB] : [pathB, pathA];
    return shorter.every(([id, branch], index) => longer[index][0] === id && longer[index][1] === branch);
}

function skipBalanced(text, pos, end, open, close) {
    const closeAt = findMatching(text, pos, open, close, end);
    return closeAt > pos ? closeAt + 1 : -1;
}

// Parse one module-scope statement; only plain built-in declarations are recorded (user types and instances are skipped).
function parseDeclStatement(text, start, end, out) {
    let pos = start;
    const skipSpace = () => {
        while (pos < end && /\s/.test(text[pos])) pos++;
    };
    skipSpace();
    while (text[pos] === '(' && text[pos + 1] === '*') {
        const attrEnd = text.indexOf('*)', pos + 2);
        if (attrEnd < 0 || attrEnd >= end) return;
        pos = attrEnd + 2;
        skipSpace();
    }
    const readWord = () => {
        if (!isIdentStart(text[pos])) return '';
        let wEnd = pos + 1;
        while (wEnd < end && isIdentChar(text[wEnd])) wEnd++;
        return text.slice(pos, wEnd);
    };
    const first = readWord();
    if (!DECL_START.has(first)) return;
    const namespace = PORT_WORDS.has(first) ? 'port' : 'net';
    let typeSkipped = false;
    for (;;) {
        skipSpace();
        if (text[pos] === '[') {
            pos = skipBalanced(text, pos, end, '[', ']');
            if (pos < 0) return;
            continue;
        }
        if (text[pos] === '(' || text[pos] === '#') return;
        const word = readWord();
        if (!word) return;
        if (DECL_TYPE_WORDS.has(word)) {
            pos += word.length;
            continue;
        }
        let peek = pos + word.length;
        while (peek < end && /\s/.test(text[peek])) peek++;
        if (!typeSkipped && (isIdentStart(text[peek]) || (text[peek] === '[' && first !== 'input' && /^\[[^\]]*\]\s*[A-Za-z_]/.test(text.slice(peek, end))))) {
            typeSkipped = true;
            pos += word.length;
            continue;
        }
        break;
    }
    for (const seg of splitTopLevelRanges(text, pos, end)) {
        let at = seg.start;
        while (at < seg.end && /\s/.test(text[at])) at++;
        if (!isIdentStart(text[at])) continue;
        let nameEnd = at + 1;
        while (nameEnd < seg.end && isIdentChar(text[nameEnd])) nameEnd++;
        out.push({name: text.slice(at, nameEnd), offset: at, namespace, kind: first});
    }
}

function collectModuleScopeDeclarations(text, start, end) {
    const decls = [];
    let depth = 0;
    let stmtStart = start;
    for (let i = start; i < end; i++) {
        const ch = text[i];
        if (ch === '(' || ch === '[' || ch === '{') {
            const close = ch === '(' ? ')' : ch === '[' ? ']' : '}';
            const next = skipBalanced(text, i, end, ch, close);
            if (next < 0) return decls;
            i = next - 1;
            continue;
        }
        if (ch === ';') {
            if (depth === 0) parseDeclStatement(text, stmtStart, i, decls);
            stmtStart = i + 1;
            continue;
        }
        if (!isIdentStart(ch) || isIdentChar(text[i - 1]) || text[i - 1] === '`') continue;
        let wEnd = i + 1;
        while (wEnd < end && isIdentChar(text[wEnd])) wEnd++;
        const word = text.slice(i, wEnd);
        const prefix = text.slice(stmtStart, i);
        if (SCOPE_OPEN.has(word) && !/\b(?:import|export|extern|pure|wait|disable)\b/.test(prefix)) {
            depth++;
            stmtStart = wEnd;
        } else if (SCOPE_CLOSE.has(word)) {
            depth = Math.max(0, depth - 1);
            let after = wEnd;
            const label = /^\s*:\s*[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(after, Math.min(end, after + 256)));
            if (label) after += label[0].length;
            stmtStart = after;
            wEnd = after;
        } else if (word === 'generate' || word === 'endgenerate') {
            stmtStart = wEnd;
        }
        i = wEnd - 1;
    }
    return decls;
}

function hasBlackboxMarker(rawModuleText) {
    return /\(\*[^)]*\bblack_?box\b|\bblack_?box\s*=\s*["']?(?:1|true|yes)\b/i.test(rawModuleText);
}

function checkEdaCompatText(text, options = {}) {
    const profile = PROFILES.includes(options.profile) ? options.profile : 'portable';
    const strict = Boolean(options.strict);
    const source = String(text || '');
    const rawLines = source.split(/\r?\n/);
    const lineStarts = buildLineStarts(source);
    const pre = scanPreprocessor(source, lineStarts);
    const masked = maskNonCode(source);
    const declMasked = applyMaskRanges(masked, [...pre.macroRanges, ...pre.directiveMaskRanges]);
    const structure = parseRtlDocument(source);

    const diagnostics = [];
    const seenKeys = new Set();
    const addDiagnostic = (rule, offset, message, extra = {}) => {
        if (diagnostics.length >= MAX_DIAGNOSTICS) return;
        const {line, column} = offsetToLineCol1Based(lineStarts, offset);
        const key = `${rule}:${line}:${column}:${extra.port || ''}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        diagnostics.push({
            rule,
            severity: 'warning',
            line,
            column,
            message,
            snippet: makeSnippet(rawLines, line),
            ...extra
        });
    };

    // 0. Preprocessor balance and module-scope duplicate declarations: hard EDA errors, not advisory.
    const conditionals = analyzeConditionals(masked, (offset, message) =>
        addDiagnostic('preprocessor-unbalanced', offset, message, {severity: 'error'}));
    if (conditionals.balanced) {
        const scanText = applyMaskRanges(declMasked, conditionals.directiveRanges);
        for (const mod of structure.modules || []) {
            if (mod.headerEnd == null || mod.endOffset == null) continue;
            const bodyEnd = Math.max(mod.headerEnd + 1, mod.endOffset - 'endmodule'.length);
            const seen = [];
            const ansi = /\b(?:input|output|inout)\b/.test(masked.slice(mod.offset, mod.headerEnd));
            if (ansi) {
                for (const port of mod.ports || []) {
                    if (port.name && port.nameOffset != null) seen.push({name: port.name, offset: port.nameOffset, namespace: 'ansi'});
                }
            }
            for (const decl of collectModuleScopeDeclarations(scanText, mod.headerEnd + 1, bodyEnd)) {
                const path = conditionals.pathAt(decl.offset);
                const prior = seen.find(item => item.name === decl.name
                    && (item.namespace === decl.namespace || item.namespace === 'ansi')
                    && branchesMayCoexist(item.path || conditionals.pathAt(item.offset), path));
                if (prior) {
                    const firstLine = offsetToLineCol1Based(lineStarts, prior.offset).line;
                    if (prior.namespace === 'ansi') {
                        addDiagnostic(
                            'ansi-port-redeclared',
                            decl.offset,
                            `"${decl.name}" redeclares ANSI port of module "${mod.name}" (header line ${firstLine}; Vivado [Synth 8-2611]); put the type in the port list instead`,
                            {module: mod.name, port: decl.name}
                        );
                    } else {
                        addDiagnostic(
                            'duplicate-declaration',
                            decl.offset,
                            `"${decl.name}" is declared again in module "${mod.name}" (first at line ${firstLine})`,
                            {severity: 'error', module: mod.name, port: decl.name}
                        );
                    }
                }
                seen.push({...decl, path});
            }
        }
    }

    if (SV_SUBSET_PROFILES.has(profile)) {
        // 1. package / import pkg::*; / pkg::sym
        for (const pkg of structure.packages || []) {
            addDiagnostic(
                'sv-package-import',
                pkg.offset ?? pkg.nameOffset ?? 0,
                `SystemVerilog package "${pkg.name}" may not be portable across Efinity/Gowin/older Verilog-2001 flows`
            );
        }
        for (const imp of structure.imports || []) {
            addDiagnostic(
                'sv-package-import',
                imp.packageOffset ?? 0,
                `SystemVerilog package import "${imp.packageName}::${imp.symbol}" limits cross-EDA portability (prefer \`include headers for portable RTL)`
            );
        }
        const scopeLines = new Set((structure.imports || []).map(imp => imp.line).filter(l => l != null));
        const scopeRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\s*::\s*([A-Za-z_][A-Za-z0-9_$]*)\b/g;
        let sm;
        while ((sm = scopeRe.exec(declMasked))) {
            const {line} = offsetToLineCol1Based(lineStarts, sm.index);
            if (scopeLines.has(line - 1)) continue;
            addDiagnostic(
                'sv-package-import',
                sm.index,
                `Scoped package reference "${sm[1]}::${sm[2]}" limits cross-EDA portability`
            );
        }

        // 2. typedef struct / typedef enum / unpacked struct ports
        const typedefStructEnumLines = new Set();
        for (const sym of structure.symbols || []) {
            if (sym.kind === 'typedef' && (sym.typeKind === 'struct' || sym.typeKind === 'enum')) {
                const off = sym.offset ?? sym.nameOffset ?? 0;
                typedefStructEnumLines.add(offsetToLineCol1Based(lineStarts, off).line);
                addDiagnostic(
                    'sv-typedef-struct-enum',
                    off,
                    `SystemVerilog "typedef ${sym.typeKind}" (${sym.name}) may fail in strict Verilog-2001 / older multi-EDA synthesis`
                );
            }
        }
        const unpackedStructRe = /\bstruct\b(?!\s+packed\b)/g;
        let um;
        while ((um = unpackedStructRe.exec(declMasked))) {
            const {line} = offsetToLineCol1Based(lineStarts, um.index);
            if (typedefStructEnumLines.has(line)) continue;
            addDiagnostic(
                'sv-typedef-struct-enum',
                um.index,
                'Unpacked SystemVerilog struct/port limits cross-EDA synthesis portability'
            );
        }

        // 3. for (int i = ...) inline loop variable declaration
        const forInlineRe = /\bfor\s*\(\s*(int|integer|shortint|longint|byte|bit|logic|reg)\b(?:\s+(?:signed|unsigned))?(?:\s*\[[^\]]*\])*\s+[A-Za-z_][A-Za-z0-9_$]*/g;
        let fm;
        while ((fm = forInlineRe.exec(declMasked))) {
            addDiagnostic(
                'sv-for-inline-decl',
                fm.index,
                `Inline loop variable declaration "for (${fm[1]} ...)" requires SV-2005+ and fails in Verilog-2001 EDA flows`
            );
        }

        // 4. SV static type cast: int'(...), signed'(...), 16'(...), P_W'(...)
        const castRe = /(?:(?:\b(?:[A-Za-z_][A-Za-z0-9_$]*|\d+)|[\]\)]))\s*'\s*\(/g;
        let cm;
        while ((cm = castRe.exec(declMasked))) {
            const token = cm[0].replace(/\s*'\s*\($/, '');
            addDiagnostic(
                'sv-static-cast',
                cm.index,
                `SystemVerilog static cast "${token}'(...)" is unsupported in Verilog-2001 / non-SV-2012 synthesis tools`
            );
        }
    }

    // 5. Potential Vivado [Synth 8-3848]: declared output port never assigned in module body
    for (const mod of structure.modules || []) {
        const outputPorts = (mod.ports || []).filter(port => port.direction === 'output');
        if (!outputPorts.length) continue;

        const hasIncludeInside = (structure.includes || []).some(
            inc => inc.offset != null && inc.offset >= mod.offset && inc.offset <= mod.endOffset
        );
        if (hasIncludeInside) continue;

        const bodyEnd = Math.max(mod.headerEnd + 1, mod.endOffset - 'endmodule'.length);
        const bodyMasked = declMasked.slice(mod.headerEnd + 1, bodyEnd);
        if (!bodyMasked.trim()) continue;
        const preWindow = source.slice(Math.max(0, mod.offset - 256), mod.offset).replace(/^[\s\S]*\bendmodule\b/i, '');
        if (hasBlackboxMarker(preWindow + source.slice(mod.offset, mod.endOffset))) continue;

        const {driven, skipModule} = collectAssignedAndConnectedIdentifiers(declMasked, mod, structure);
        if (skipModule) continue;

        for (const port of outputPorts) {
            if (!driven.has(port.name)) {
                addDiagnostic(
                    'unassigned-output-port',
                    port.nameOffset ?? mod.nameOffset ?? mod.offset,
                    `Output port "${port.name}" in module "${mod.name}" has no driver detected in module body (potential Vivado [Synth 8-3848])`,
                    {module: mod.name, port: port.name}
                );
            }
        }
    }

    diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);

    const byRule = {};
    for (const item of diagnostics) {
        byRule[item.rule] = (byRule[item.rule] || 0) + 1;
    }
    const errors = diagnostics.filter(item => item.severity === 'error').length;
    const warnings = diagnostics.length - errors;
    const ok = errors === 0 && (!strict || warnings === 0);
    const status = errors > 0 ? 'violations' : warnings > 0 ? (strict ? 'violations' : 'warnings') : 'clean';

    return {
        tool: 'otter-rtl-coding',
        action: 'check-eda-compat',
        interfaceVersion: 1,
        ok,
        status,
        profile,
        strict,
        warnings,
        errors,
        byRule,
        diagnostics,
        wrote: false,
        notCovered: CHECKER_NOT_COVERED
    };
}

function checkEdaCompatFile(filePath, options = {}) {
    const absolutePath = path.resolve(filePath);
    if (!/\.(v|sv|vh|svh)$/i.test(absolutePath)) {
        throw new Error('only .v/.sv/.vh/.svh files are supported');
    }
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
        throw new Error(`file not found: ${absolutePath}`);
    }
    const realPath = fs.realpathSync(absolutePath);
    if (options.projectRoot) {
        const relative = path.relative(fs.realpathSync(options.projectRoot), realPath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            throw new Error('file must stay inside the selected project');
        }
    }
    const bytes = fs.readFileSync(realPath);
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    const result = checkEdaCompatText(text, options);
    return {
        file: absolutePath,
        ...result
    };
}

module.exports = {
    CHECKER_NOT_COVERED,
    PROFILES,
    checkEdaCompatFile,
    checkEdaCompatText
};

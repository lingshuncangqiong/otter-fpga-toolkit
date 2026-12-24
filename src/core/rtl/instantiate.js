'use strict';

const {padToTab} = require('../formatter/interface-renderer');

const PARAM_TYPE_WORDS = new Set([
    'integer', 'int', 'shortint', 'longint', 'byte', 'bit', 'logic', 'reg',
    'real', 'shortreal', 'realtime', 'time', 'string', 'chandle', 'signed',
    'unsigned', 'type'
]);

const PORT_TYPE_WORDS = new Set([
    'wire', 'reg', 'logic', 'bit', 'byte', 'shortint', 'int', 'longint',
    'integer', 'signed', 'unsigned', 'real', 'shortreal', 'realtime', 'time',
    'string', 'chandle', 'tri', 'tri0', 'tri1', 'wand', 'wor', 'triand',
    'trior', 'trireg', 'supply0', 'supply1', 'var', 'const'
]);

const BUILTIN_PORT_DATA_TYPES = new Set([
    'wire', 'reg', 'logic', 'bit', 'byte', 'shortint', 'int', 'longint',
    'integer', 'real', 'shortreal', 'realtime', 'time', 'string', 'chandle',
    'tri', 'tri0', 'tri1', 'wand', 'wor', 'triand', 'trior', 'trireg',
    'supply0', 'supply1'
]);

function stripCommentsPreservingStrings(text) {
    const chars = String(text || '').split('');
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
            if (ch === '\\' && i + 1 < chars.length) i++;
            else if (ch === '"') state = 'code';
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
            state = 'string';
        }
    }
    return chars.join('');
}

function stripAttributesAndDirectives(text) {
    const chars = String(text || '').split('');
    let inString = false;
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const next = chars[i + 1];
        if (inString) {
            if (ch === '\\' && i + 1 < chars.length) i++;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '(' && next === '*') {
            let end = -1;
            let attrStr = false;
            for (let j = i + 2; j < chars.length - 1; j++) {
                if (attrStr) {
                    if (chars[j] === '\\') j++;
                    else if (chars[j] === '"') attrStr = false;
                    continue;
                }
                if (chars[j] === '"') {
                    attrStr = true;
                    continue;
                }
                if (chars[j] === '*' && chars[j + 1] === ')') {
                    end = j + 2;
                    break;
                }
            }
            if (end > 0) {
                for (let k = i; k < end; k++) {
                    if (chars[k] !== '\r' && chars[k] !== '\n') chars[k] = ' ';
                }
                i = end - 1;
                continue;
            }
        }
        if (ch === '`') {
            const m = /^`(?:ifdef|ifndef|elsif|else|endif|undef|timescale|default_nettype|pragma|resetall|celldefine|endcelldefine|include)\b/.exec(text.slice(i));
            if (m) {
                let k = i;
                while (k < chars.length && chars[k] !== '\r' && chars[k] !== '\n') {
                    chars[k] = ' ';
                    k++;
                }
                i = k - 1;
            }
        }
    }
    return chars.join('');
}

function findMatchingDelimiter(text, openOffset, openChar = '(', closeChar = ')', limit = text.length) {
    if (text[openOffset] !== openChar) return -1;
    let depth = 0;
    let inString = false;
    for (let i = openOffset; i < limit; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\' && i + 1 < limit) i++;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === openChar) depth++;
        else if (ch === closeChar) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findStatementSemi(text, start, limit = text.length) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let inString = false;
    for (let i = start; i < limit; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\' && i + 1 < limit) i++;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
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

function spComma(s) {
    const text = String(s || '');
    const result = [];
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let inString = false;
    let current = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            current += ch;
            if (ch === '\\' && i + 1 < text.length) {
                current += text[++i];
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            current += ch;
            continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
            result.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) result.push(current);
    return result;
}

function findTopLevelEquals(text) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\' && i + 1 < text.length) i++;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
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

function readDimensions(text, startOffset) {
    let cursor = startOffset;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    const dimStart = cursor;
    let dims = '';
    while (text[cursor] === '[') {
        const close = findMatchingDelimiter(text, cursor, '[', ']');
        if (close < 0) break;
        dims += text.slice(cursor, close + 1).replace(/\s+/g, '');
        cursor = close + 1;
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    }
    return {dims, nextOffset: dims ? cursor : dimStart};
}

function parseParamLhs(lhsRaw) {
    let rest = String(lhsRaw || '').trim();
    if (!rest) return null;

    if (/^type\b/.test(rest)) {
        const afterType = rest.slice(4).trim();
        const nm = /^([A-Za-z_][A-Za-z0-9_$]*)/.exec(afterType);
        return nm ? {width: '', name: nm[1]} : null;
    }

    const tokens = [];
    let cursor = 0;
    while (cursor < rest.length) {
        while (cursor < rest.length && /\s/.test(rest[cursor])) cursor++;
        if (cursor >= rest.length) break;
        if (rest[cursor] === '[') {
            const close = findMatchingDelimiter(rest, cursor, '[', ']');
            if (close < 0) break;
            tokens.push({kind: 'dims', text: rest.slice(cursor, close + 1).replace(/\s+/g, '')});
            cursor = close + 1;
            continue;
        }
        const qm = /^([A-Za-z_][A-Za-z0-9_$]*\s*::\s*[A-Za-z_][A-Za-z0-9_$]*)/.exec(rest.slice(cursor));
        if (qm) {
            tokens.push({kind: 'qtype', text: qm[1].replace(/\s+/g, '')});
            cursor += qm[0].length;
            continue;
        }
        const im = /^([A-Za-z_][A-Za-z0-9_$]*)/.exec(rest.slice(cursor));
        if (im) {
            tokens.push({kind: 'ident', text: im[1]});
            cursor += im[0].length;
            continue;
        }
        cursor++;
    }

    // 剥离尾部 unpacked 维度（位于参数名之后的 [...]，支持多维）
    let lastIdentIdx = -1;
    for (let i = tokens.length - 1; i >= 0; i--) {
        if (tokens[i].kind === 'ident') {
            lastIdentIdx = i;
            break;
        }
    }
    if (lastIdentIdx < 0) return null;
    tokens.length = lastIdentIdx + 1;
    const nameTok = tokens[lastIdentIdx];

    let width = '';
    for (let i = tokens.length - 2; i >= 0; i--) {
        if (tokens[i].kind === 'dims') width = tokens[i].text + width;
        else break;
    }
    if (PARAM_TYPE_WORDS.has(nameTok.text) && tokens.length === 1) return null;
    return {width, name: nameTok.text};
}

function parseParams(s) {
    if (!s || !s.trim()) return [];
    const cleaned = stripAttributesAndDirectives(stripCommentsPreservingStrings(s));
    const result = [];
    let currentKind = 'parameter';
    for (const rawItem of spComma(cleaned)) {
        let item = rawItem.trim();
        if (!item) continue;
        const kwMatch = /^(parameter|localparam)\b/.exec(item);
        if (kwMatch) {
            currentKind = kwMatch[1];
            item = item.slice(kwMatch[0].length).trim();
        }
        if (currentKind === 'localparam') continue;
        if (!item) continue;
        const eqIdx = findTopLevelEquals(item);
        const lhs = (eqIdx >= 0 ? item.slice(0, eqIdx) : item).trim();
        const value = eqIdx >= 0 ? item.slice(eqIdx + 1).trim() : '';
        const parsed = parseParamLhs(lhs);
        if (!parsed) continue;
        result.push({width: parsed.width, name: parsed.name, value});
    }
    return result;
}

function tokenizePortItem(item) {
    const eqIdx = findTopLevelEquals(item);
    const lhs = (eqIdx >= 0 ? item.slice(0, eqIdx) : item).trim();
    const tokens = [];
    let cursor = 0;
    while (cursor < lhs.length) {
        while (cursor < lhs.length && /\s/.test(lhs[cursor])) cursor++;
        if (cursor >= lhs.length) break;
        if (lhs[cursor] === '[') {
            const close = findMatchingDelimiter(lhs, cursor, '[', ']');
            if (close < 0) break;
            tokens.push({kind: 'dims', text: lhs.slice(cursor, close + 1).replace(/\s+/g, '')});
            cursor = close + 1;
            continue;
        }
        const m = /^([A-Za-z_][A-Za-z0-9_$]*(?:\s*(?:::|\.)\s*[A-Za-z_][A-Za-z0-9_$]*)*)/.exec(lhs.slice(cursor));
        if (m) {
            tokens.push({kind: 'word', text: m[1].replace(/\s+/g, '')});
            cursor += m[0].length;
            continue;
        }
        cursor++;
    }
    // 剥离端口名后面的 unpacked 数组维度（支持多维）
    let lastWordIdx = -1;
    for (let i = tokens.length - 1; i >= 0; i--) {
        if (tokens[i].kind === 'word') {
            lastWordIdx = i;
            break;
        }
    }
    if (lastWordIdx >= 0) tokens.length = lastWordIdx + 1;
    return tokens;
}

function parsePorts(s, state = null) {
    if (!s || !s.trim()) return [];
    const cleaned = stripAttributesAndDirectives(stripCommentsPreservingStrings(s));
    const result = [];
    const ctx = state || {dir: '', type: '', width: ''};

    for (const rawItem of spComma(cleaned)) {
        const item = rawItem.trim();
        if (!item) continue;
        const tokens = tokenizePortItem(item);
        if (!tokens.length) continue;

        const firstWord = tokens[0].kind === 'word' ? tokens[0].text : '';
        if (/^(input|output|inout|ref)$/.test(firstWord)) {
            ctx.dir = firstWord;
            let idx = 1;
            while (idx < tokens.length && tokens[idx].kind === 'word' && (tokens[idx].text === 'var' || tokens[idx].text === 'const')) {
                idx++;
            }
            const nameTok = tokens[tokens.length - 1];
            if (!nameTok || nameTok.kind !== 'word' || tokens.length - 1 < idx) continue;
            const portName = nameTok.text;
            let width = '';
            let prefixEnd = tokens.length - 1;
            while (prefixEnd > idx && tokens[prefixEnd - 1].kind === 'dims') {
                width = tokens[prefixEnd - 1].text + width;
                prefixEnd--;
            }
            const typeWords = [];
            for (let k = idx; k < prefixEnd; k++) {
                if (tokens[k].kind === 'word') typeWords.push(tokens[k].text);
            }
            ctx.type = typeWords.join(' ');
            ctx.width = width;
            result.push({
                dir: ctx.dir,
                type: ctx.type || (ctx.dir === 'output' ? 'wire' : ''),
                width: ctx.width,
                name: portName
            });
            continue;
        }

        // 无方向关键词：区分裸端口继承（input wire a, b）与 interface.modport / 包限定类型 / typedef 端口
        const isBareInherited = tokens.length === 1
            && tokens[0].kind === 'word'
            && !tokens[0].text.includes('.')
            && !tokens[0].text.includes('::')
            && !PORT_TYPE_WORDS.has(tokens[0].text)
            && Boolean(ctx.dir);

        if (isBareInherited) {
            result.push({
                dir: ctx.dir,
                type: ctx.type || (ctx.dir === 'output' ? 'wire' : ''),
                width: ctx.width,
                name: tokens[0].text
            });
            continue;
        }

        // interface.modport / pkg::type_t / my_if bus 等独立类型端口：绝不继承前一个端口方向
        ctx.dir = '';
        ctx.type = '';
        ctx.width = '';
        const nameTok = tokens[tokens.length - 1];
        if (!nameTok || nameTok.kind !== 'word') continue;
        let width = '';
        let prefixEnd = tokens.length - 1;
        while (prefixEnd > 0 && tokens[prefixEnd - 1].kind === 'dims') {
            width = tokens[prefixEnd - 1].text + width;
            prefixEnd--;
        }
        const typeWords = [];
        for (let k = 0; k < prefixEnd; k++) {
            if (tokens[k].kind === 'word') typeWords.push(tokens[k].text);
        }
        const typeStr = typeWords.join(' ');
        if (!typeStr) continue;
        const hasModportOrIface = typeWords.some(w => w.includes('.')) || !BUILTIN_PORT_DATA_TYPES.has(typeWords[0]);
        result.push({
            dir: typeStr.includes('.') ? 'interface' : (hasModportOrIface ? 'interface' : ''),
            type: typeStr,
            width,
            name: nameTok.text
        });
    }
    return result;
}

function skipLeadingModuleImports(text, startOffset) {
    let cursor = startOffset;
    while (cursor < text.length) {
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
        if (!/^import\b/.test(text.slice(cursor))) break;
        const semi = findStatementSemi(text, cursor + 6);
        if (semi < 0) break;
        cursor = semi + 1;
    }
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    return cursor;
}

function findModuleHeaderParts(cleaned) {
    const modRe = /\bmodule\s+(?:(?:automatic|static)\s+)?([A-Za-z_][A-Za-z0-9_$]*)\b/g;
    let match;
    while ((match = modRe.exec(cleaned))) {
        const before = cleaned.slice(Math.max(0, match.index - 20), match.index);
        if (/\bextern\s*$/.test(before)) continue;
        const name = match[1];
        let cursor = match.index + match[0].length;
        cursor = skipLeadingModuleImports(cleaned, cursor);

        let paramStart = -1;
        let paramEnd = -1;
        if (cleaned[cursor] === '#') {
            cursor++;
            while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor++;
            if (cleaned[cursor] === '(') {
                const close = findMatchingDelimiter(cleaned, cursor, '(', ')');
                if (close < 0) return null;
                paramStart = cursor;
                paramEnd = close;
                cursor = close + 1;
                while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor++;
            }
        }

        let portStart = -1;
        let portEnd = -1;
        if (cleaned[cursor] === '(') {
            const close = findMatchingDelimiter(cleaned, cursor, '(', ')');
            if (close < 0) return null;
            portStart = cursor;
            portEnd = close;
            cursor = close + 1;
            while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor++;
        }

        if (cleaned[cursor] !== ';') {
            const semi = findStatementSemi(cleaned, cursor);
            if (semi < 0) return null;
            cursor = semi;
        }
        const headerEnd = cursor;
        const endModMatch = /\bendmodule\b/.exec(cleaned.slice(headerEnd + 1));
        const bodyEnd = endModMatch ? headerEnd + 1 + endModMatch.index : cleaned.length;
        return {
            name,
            moduleStart: match.index,
            paramStart,
            paramEnd,
            portStart,
            portEnd,
            headerEnd,
            bodyEnd
        };
    }
    return null;
}

function parseNonAnsiBodyPorts(bodyText, headerNames) {
    const stopRe = /\b(function|task|always|always_comb|always_ff|always_latch|initial|generate)\b/;
    const stopMatch = stopRe.exec(bodyText);
    const limit = stopMatch ? stopMatch.index : bodyText.length;
    const declRe = /\b(input|output|inout)\b/g;
    const portsByName = new Map();
    const order = [];
    let match;
    while ((match = declRe.exec(bodyText)) && match.index < limit) {
        const semi = findStatementSemi(bodyText, match.index + match[0].length, limit);
        if (semi < 0) break;
        const stmt = bodyText.slice(match.index, semi);
        for (const port of parsePorts(stmt)) {
            if (!portsByName.has(port.name)) {
                portsByName.set(port.name, port);
                order.push(port.name);
            }
        }
        declRe.lastIndex = semi + 1;
    }

    if (headerNames && headerNames.length) {
        const ordered = [];
        const seen = new Set();
        for (const hName of headerNames) {
            if (portsByName.has(hName) && !seen.has(hName)) {
                ordered.push(portsByName.get(hName));
                seen.add(hName);
            }
        }
        for (const bName of order) {
            if (!seen.has(bName)) {
                ordered.push(portsByName.get(bName));
                seen.add(bName);
            }
        }
        return ordered;
    }
    return order.map(name => portsByName.get(name));
}

function parseModule(text) {
    const cleaned = stripAttributesAndDirectives(stripCommentsPreservingStrings(text));
    const header = findModuleHeaderParts(cleaned);
    if (!header) return null;

    const paramStr = header.paramStart >= 0 ? cleaned.slice(header.paramStart + 1, header.paramEnd) : '';
    const portStr = header.portStart >= 0 ? cleaned.slice(header.portStart + 1, header.portEnd) : '';
    const params = parseParams(paramStr);

    let ports = parsePorts(portStr);
    if (!ports.length) {
        const bareNames = spComma(portStr)
            .map(item => item.trim())
            .filter(item => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(item));
        const bodyText = cleaned.slice(header.headerEnd + 1, header.bodyEnd);
        if (bareNames.length || !portStr.trim()) {
            ports = parseNonAnsiBodyPorts(bodyText, bareNames);
        }
    }

    return {name: header.name, params, ports};
}

function lineIndexFromOffset(lineStarts, offset) {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lineStarts[mid] <= offset) low = mid + 1;
        else high = mid - 1;
    }
    return Math.max(0, high);
}

// 从原始文本提取 section注释/参数/端口声明行原文
function extractComments(text, mod) {
    const result = {ports: {}};
    const source = String(text || '');
    const cleaned = stripAttributesAndDirectives(stripCommentsPreservingStrings(source));
    const header = findModuleHeaderParts(cleaned);
    if (!header) return result;

    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '\n') lineStarts.push(i + 1);
    }
    const lines = source.split(/\r?\n/);

    const recordLineDecls = (regionStart, regionEnd, parseLineItems) => {
        const startLine = lineIndexFromOffset(lineStarts, regionStart);
        const endLine = lineIndexFromOffset(lineStarts, regionEnd);
        let pendingSection = null;
        for (let ln = startLine; ln <= endLine && ln < lines.length; ln++) {
            const rawLine = lines[ln];
            const lineStartOffset = lineStarts[ln];
            const lineEndOffset = lineStartOffset + rawLine.length;
            const sliceStart = Math.max(lineStartOffset, regionStart);
            const sliceEnd = Math.min(lineEndOffset, regionEnd);
            const clipped = sliceStart < sliceEnd ? source.slice(sliceStart, sliceEnd) : '';
            const trimmed = clipped.trim();
            if (!trimmed) continue;
            if (/^\/\//.test(trimmed)) {
                pendingSection = rawLine;
                continue;
            }
            const cleanedSlice = cleaned.slice(sliceStart, sliceEnd);
            const codePart = cleanedSlice.replace(/^[\s,]+|[,;\s]+$/g, '');
            if (!codePart) continue;
            const declLine = (sliceStart === lineStartOffset && sliceEnd === lineEndOffset)
                ? rawLine
                : trimmed.replace(/^[\s,]+|[,;\s]+$/g, '');
            const names = parseLineItems(codePart);
            for (const name of names) {
                if (!result.ports[name]) result.ports[name] = {};
                if (pendingSection) {
                    result.ports[name].section = pendingSection;
                    pendingSection = null;
                }
                result.ports[name].decl = declLine;
            }
        }
    };

    if (header.paramStart >= 0) {
        let currentParamKind = 'parameter';
        recordLineDecls(header.paramStart + 1, header.paramEnd, codePart => {
            const out = [];
            for (const item of spComma(codePart)) {
                let s = item.trim();
                if (!s) continue;
                const kw = /^(parameter|localparam)\b/.exec(s);
                if (kw) {
                    currentParamKind = kw[1];
                    s = s.slice(kw[0].length).trim();
                }
                if (currentParamKind === 'localparam') continue;
                const eqIdx = findTopLevelEquals(s);
                const lhs = (eqIdx >= 0 ? s.slice(0, eqIdx) : s).trim();
                const parsed = parseParamLhs(lhs);
                if (parsed) out.push(parsed.name);
            }
            return out;
        });
    }

    const portCtx = {dir: '', type: '', width: ''};
    if (mod && mod.ports && mod.ports.length) {
        const parsedAnsi = header.portStart >= 0
            ? parsePorts(cleaned.slice(header.portStart + 1, header.portEnd))
            : [];
        if (parsedAnsi.length) {
            recordLineDecls(header.portStart + 1, header.portEnd, codePart => parsePorts(codePart, portCtx).map(p => p.name));
        } else {
            const bodySlice = cleaned.slice(header.headerEnd + 1, header.bodyEnd);
            const stopMatch = /\b(function|task|always|always_comb|always_ff|always_latch|initial|generate)\b/.exec(bodySlice);
            const bodyLimit = header.headerEnd + 1 + (stopMatch ? stopMatch.index : bodySlice.length);
            recordLineDecls(header.headerEnd + 1, bodyLimit, codePart => parsePorts(codePart, portCtx).map(p => p.name));
        }
    }

    return result;
}

function genInst(mod, indent) {
    const tab = indent.length || 4;
    const comments = mod.comments || {ports: {}};
    let mp = 0;
    let mv = 0;
    mod.params.forEach(p => {
        if (p.name.length > mp) mp = p.name.length;
        if (p.name.length > mv) mv = p.name.length;
    });
    mod.ports.forEach(p => {
        if (p.name.length > mp) mp = p.name.length;
        if (p.name.length > mv) mv = p.name.length;
    });
    const pCol = padToTab(mp + 2, tab) + tab;
    const cpCol = padToTab(pCol + mv + 1, tab);
    const name = mod.name;
    const iname = name + '_U0';
    const ls = [];
    if (mod.params.length) {
        ls.push(name + ' #(');
        mod.params.forEach((p, i) => {
            const ci = comments.ports[p.name] || {};
            if (ci.section) ls.push(ci.section);
            let comment = '';
            if (ci && ci.decl) comment = ci.decl.replace(/^\s+/, '');
            else comment = 'parameter ' + p.name + ' = ' + (p.value || '');
            let l = indent + '.' + p.name;
            l += ' '.repeat(Math.max(1, pCol - l.length));
            l += '(' + p.name;
            l += ' '.repeat(Math.max(1, cpCol - l.length));
            l += (i === mod.params.length - 1) ? ') ' : '),';
            l += '// ' + comment;
            ls.push(l);
        });
        ls.push(') ' + iname + ' (');
    } else {
        ls.push(name + ' ' + iname + ' (');
    }
    mod.ports.forEach((p, i) => {
        const ci = comments.ports[p.name] || {};
        if (ci.section) ls.push(ci.section);
        let l = indent + '.' + p.name;
        l += ' '.repeat(Math.max(1, pCol - l.length));
        l += '(' + p.name;
        l += ' '.repeat(Math.max(1, cpCol - l.length));
        if (i === mod.ports.length - 1) l += ') ';
        else l += '),';
        l += '// ' + ((ci.decl || '').replace(/^\s+/, ''));
        ls.push(l);
    });
    ls.push(');');
    return '\n' + ls.join('\n') + '\n';
}

module.exports = {
    extractComments,
    genInst,
    parseModule,
    parseParams,
    parsePorts,
    spComma
};

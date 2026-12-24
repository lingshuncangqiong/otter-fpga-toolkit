'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_EXCLUDE_DIRS = new Set([
    '.git',
    'node_modules',
    '99_垃圾堆',
    '99_trash',
    '.runs',
    '.gen',
    '.deps',
    '.cache',
    '.xil',
    'xsim.dir',
    'ip_user_files'
]);

const DEFAULT_EXCLUDE_DIR_SUFFIXES = ['.runs', '.gen', '.cache', '.ip_user_files', '.sim', '.hw'];
const RTL_INCLUDE_EXTS = new Set(['.svh', '.vh', '.sv', '.v']);

function normalizePathKey(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isExcludedDirName(name) {
    if (!name) return false;
    const lower = String(name).toLowerCase();
    if (DEFAULT_EXCLUDE_DIRS.has(lower)) return true;
    return DEFAULT_EXCLUDE_DIR_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

function isExcludedPath(filePath, extraExcludeNames) {
    if (!filePath) return true;
    const segments = path.resolve(String(filePath)).split(/[\\/]+/);
    for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        if (!seg) continue;
        if (isExcludedDirName(seg)) return true;
        if (extraExcludeNames && extraExcludeNames.has(seg.toLowerCase())) return true;
    }
    return false;
}

function isPathInside(candidate, root) {
    if (!candidate || !root) return false;
    const normCand = normalizePathKey(candidate);
    const normRoot = normalizePathKey(root);
    const rel = path.relative(normRoot, normCand);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(targetPath) {
    try {
        return fs.realpathSync(targetPath);
    } catch {
        return null;
    }
}

function isExistingFile(filePath) {
    if (!filePath) return false;
    try {
        const stat = fs.statSync(filePath);
        return stat.isFile();
    } catch {
        return false;
    }
}

function isExistingDir(dirPath) {
    if (!dirPath) return false;
    try {
        const stat = fs.statSync(dirPath);
        return stat.isDirectory();
    } catch {
        return false;
    }
}

function safeFileStat(filePath) {
    try {
        return fs.statSync(filePath);
    } catch {
        return null;
    }
}

// ---------- Lightweight Zero-Dependency YAML Parser for FuseSoC .core ----------

function stripYamlComment(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote === "'") {
            if (ch === "'" && line[i + 1] === "'") {
                i++;
                continue;
            }
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
            return line.slice(0, i);
        }
    }
    return line;
}

function countFlowDelta(text) {
    let square = 0;
    let curly = 0;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
            if (ch === "'" && text[i + 1] === "'") {
                i++;
                continue;
            }
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '[') square++;
        else if (ch === ']') square--;
        else if (ch === '{') curly++;
        else if (ch === '}') curly--;
    }
    return {square, curly};
}

function preprocessYamlLines(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    const rawLines = clean.split(/\r?\n/);
    const logical = [];
    for (let i = 0; i < rawLines.length; i++) {
        const stripped = stripYamlComment(rawLines[i]).replace(/\s+$/, '');
        if (!stripped.trim()) continue;
        const trimmed = stripped.trim();
        if (trimmed === '---' || trimmed === '...' || /^CAPI\s*=\s*2\s*:?$/i.test(trimmed)) continue;
        const indent = stripped.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
        let combined = trimmed;
        let delta = countFlowDelta(combined);
        while ((delta.square > 0 || delta.curly > 0) && i + 1 < rawLines.length) {
            i++;
            const nextStripped = stripYamlComment(rawLines[i]).trim();
            if (!nextStripped) continue;
            combined += ' ' + nextStripped;
            delta = countFlowDelta(combined);
        }
        logical.push({indent, text: combined});
    }
    return logical;
}

function splitYamlTopLevel(text, delimiter = ',') {
    const parts = [];
    let start = 0;
    let square = 0;
    let curly = 0;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
            if (ch === "'" && text[i + 1] === "'") {
                i++;
                continue;
            }
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === delimiter && square === 0 && curly === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

function splitYamlKeyValue(text, allowTightColon = false) {
    let square = 0;
    let curly = 0;
    let quote = null;
    let tightColonIndex = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
            if (ch === "'" && text[i + 1] === "'") {
                i++;
                continue;
            }
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === ':' && square === 0 && curly === 0) {
            const next = text[i + 1];
            if (next === undefined || /\s/.test(next)) {
                return {
                    key: unquoteYamlScalar(text.slice(0, i).trim()),
                    rest: text.slice(i + 1).trim()
                };
            }
            if (allowTightColon && tightColonIndex < 0) tightColonIndex = i;
        }
    }
    if (allowTightColon && tightColonIndex > 0) {
        return {
            key: unquoteYamlScalar(text.slice(0, tightColonIndex).trim()),
            rest: text.slice(tightColonIndex + 1).trim()
        };
    }
    return null;
}

function unquoteYamlScalar(raw) {
    const s = String(raw || '').trim();
    if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
        return s.slice(1, -1).replace(/''/g, "'");
    }
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        return s.slice(1, -1).replace(/\\(.)/g, (_, esc) => {
            if (esc === 'n') return '\n';
            if (esc === 'r') return '\r';
            if (esc === 't') return '\t';
            return esc;
        });
    }
    return s;
}

function parseYamlInline(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
        return unquoteYamlScalar(s);
    }
    if (s.startsWith('[') && s.endsWith(']')) {
        const inner = s.slice(1, -1).trim();
        if (!inner) return [];
        return splitYamlTopLevel(inner, ',').map(item => item.trim()).filter(Boolean).map(item => {
            const kv = splitYamlKeyValue(item, false);
            if (kv) return {[kv.key]: parseYamlInline(kv.rest)};
            return parseYamlInline(item);
        });
    }
    if (s.startsWith('{') && s.endsWith('}')) {
        const inner = s.slice(1, -1).trim();
        if (!inner) return {};
        const obj = {};
        for (const item of splitYamlTopLevel(inner, ',')) {
            const trimmed = item.trim();
            if (!trimmed) continue;
            const kv = splitYamlKeyValue(trimmed, true);
            if (kv) obj[kv.key] = parseYamlInline(kv.rest);
        }
        return obj;
    }
    if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
    if (/^(null|~)$/i.test(s)) return null;
    if (/^[+-]?\d+$/.test(s)) return Number(s);
    return s;
}

function isSequenceLine(line) {
    return !!line && (line.text === '-' || line.text.startsWith('- '));
}

function parseYamlBlock(lines, startIdx) {
    if (startIdx >= lines.length) return {value: null, nextIdx: startIdx};
    const first = lines[startIdx];
    if (isSequenceLine(first)) {
        const seqIndent = first.indent;
        const arr = [];
        let idx = startIdx;
        while (idx < lines.length && lines[idx].indent === seqIndent && isSequenceLine(lines[idx])) {
            const afterDash = lines[idx].text.slice(1).trim();
            if (!afterDash) {
                idx++;
                if (idx < lines.length && lines[idx].indent > seqIndent) {
                    const child = parseYamlBlock(lines, idx);
                    arr.push(child.value);
                    idx = child.nextIdx;
                } else {
                    arr.push(null);
                }
                continue;
            }
            const kv = splitYamlKeyValue(afterDash, false);
            if (kv) {
                const itemObj = {};
                idx++;
                if (kv.rest !== '') {
                    itemObj[kv.key] = parseYamlInline(kv.rest);
                } else if (idx < lines.length && lines[idx].indent > seqIndent) {
                    const child = parseYamlBlock(lines, idx);
                    itemObj[kv.key] = child.value;
                    idx = child.nextIdx;
                } else {
                    itemObj[kv.key] = null;
                }
                if (idx < lines.length && lines[idx].indent > seqIndent && !isSequenceLine(lines[idx])) {
                    const siblingIndent = lines[idx].indent;
                    while (idx < lines.length && lines[idx].indent === siblingIndent && !isSequenceLine(lines[idx])) {
                        const sibKv = splitYamlKeyValue(lines[idx].text, false);
                        if (!sibKv) {
                            idx++;
                            continue;
                        }
                        idx++;
                        if (sibKv.rest !== '') {
                            itemObj[sibKv.key] = parseYamlInline(sibKv.rest);
                        } else if (idx < lines.length && (lines[idx].indent > siblingIndent || (lines[idx].indent === siblingIndent && isSequenceLine(lines[idx])))) {
                            const child = parseYamlBlock(lines, idx);
                            itemObj[sibKv.key] = child.value;
                            idx = child.nextIdx;
                        } else {
                            itemObj[sibKv.key] = null;
                        }
                    }
                }
                arr.push(itemObj);
            } else {
                arr.push(parseYamlInline(afterDash));
                idx++;
            }
        }
        return {value: arr, nextIdx: idx};
    }

    const mapIndent = first.indent;
    const obj = {};
    let idx = startIdx;
    while (idx < lines.length && lines[idx].indent === mapIndent && !isSequenceLine(lines[idx])) {
        const kv = splitYamlKeyValue(lines[idx].text, false);
        if (!kv) {
            idx++;
            continue;
        }
        idx++;
        if (kv.rest !== '') {
            obj[kv.key] = parseYamlInline(kv.rest);
        } else if (idx < lines.length && (lines[idx].indent > mapIndent || (lines[idx].indent === mapIndent && isSequenceLine(lines[idx])))) {
            const child = parseYamlBlock(lines, idx);
            obj[kv.key] = child.value;
            idx = child.nextIdx;
        } else {
            obj[kv.key] = null;
        }
    }
    return {value: obj, nextIdx: idx};
}

function parseSimpleYaml(text) {
    const lines = preprocessYamlLines(text);
    if (!lines.length) return {};
    return parseYamlBlock(lines, 0).value || {};
}

// ---------- FuseSoC .core & VLNV Parsing ----------

function stripConditionWrapper(raw) {
    let s = String(raw || '').trim();
    const condMatch = /^!?\s*[A-Za-z0-9_.-]+\s*\?\s*\(\s*([\s\S]+?)\s*\)$/.exec(s);
    if (condMatch) s = condMatch[1].trim();
    return s;
}

function parseVlnv(raw) {
    let s = stripConditionWrapper(raw);
    let op = '';
    const opMatch = /^(\^|~|>=|<=|>|<|=)\s*/.exec(s);
    if (opMatch) {
        op = opMatch[1];
        s = s.slice(opMatch[0].length).trim();
    }
    if (!s) return null;
    const parts = s.split(':').filter((_, idx, arr) => idx < 4 || arr.length <= 4);
    let vendor = '';
    let library = '';
    let name = '';
    let version = '';
    if (parts.length >= 3) {
        vendor = parts[0];
        library = parts[1];
        name = parts[2];
        version = parts[3] || '';
    } else if (parts.length === 2) {
        library = parts[0];
        name = parts[1];
    } else {
        name = parts[0];
    }
    const vln = vendor || library ? `${vendor}:${library}:${name}`.toLowerCase() : name.toLowerCase();
    return {
        raw: String(raw || '').trim(),
        op,
        vendor,
        library,
        name,
        version,
        vln,
        vlnv: version ? `${vln}:${version.toLowerCase()}` : vln
    };
}

function vlnvKey(vlnv) {
    if (!vlnv) return '';
    return typeof vlnv === 'string' ? (parseVlnv(vlnv)?.vln || '') : (vlnv.vln || '');
}

function compareVersions(a, b) {
    const pa = String(a || '').replace(/^v/i, '').split(/[.\-_+]/).map(n => (/^\d+$/.test(n) ? Number(n) : n));
    const pb = String(b || '').replace(/^v/i, '').split(/[.\-_+]/).map(n => (/^\d+$/.test(n) ? Number(n) : n));
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (typeof va === 'number' && typeof vb === 'number') {
            if (va !== vb) return va - vb;
        } else {
            const cmp = String(va).localeCompare(String(vb));
            if (cmp !== 0) return cmp;
        }
    }
    return 0;
}

function normalizeCoreFileEntry(item, coreDir, defaultIncludePath) {
    let relPath = '';
    let attrs = {};
    if (typeof item === 'string') {
        relPath = stripConditionWrapper(item);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const keys = Object.keys(item);
        if (keys.length === 1 && typeof item[keys[0]] === 'object' && item[keys[0]] !== null) {
            relPath = keys[0];
            attrs = item[keys[0]];
        } else if (typeof item.name === 'string') {
            relPath = item.name;
            attrs = item;
        }
    }
    if (!relPath) return null;
    const absPath = path.resolve(coreDir, relPath);
    const isIncludeFile = Boolean(attrs.is_include_file);
    const includePath = typeof attrs.include_path === 'string' && attrs.include_path.trim()
        ? attrs.include_path.trim()
        : (defaultIncludePath || null);
    let absIncludeDir = null;
    if (includePath) absIncludeDir = path.resolve(coreDir, includePath);
    else if (isIncludeFile) absIncludeDir = path.dirname(absPath);
    return {
        filePath: relPath.replace(/\\/g, '/'),
        absPath,
        isIncludeFile,
        includePath: includePath ? includePath.replace(/\\/g, '/') : null,
        absIncludeDir,
        fileType: typeof attrs.file_type === 'string' ? attrs.file_type : null
    };
}

function parseCoreFile(text, corePath) {
    const resolvedCore = path.resolve(String(corePath || ''));
    const coreDir = path.dirname(resolvedCore);
    const data = parseSimpleYaml(text);
    const vlnv = data && typeof data.name === 'string' ? parseVlnv(data.name) : null;
    const filesets = {};
    const rawFilesets = data && data.filesets && typeof data.filesets === 'object' ? data.filesets : {};
    for (const [fsName, fsRaw] of Object.entries(rawFilesets)) {
        if (!fsRaw || typeof fsRaw !== 'object') continue;
        const defaultIncludePath = typeof fsRaw.include_path === 'string' ? fsRaw.include_path.trim() : null;
        const dependRaw = Array.isArray(fsRaw.depend) ? fsRaw.depend : [];
        const depend = [];
        for (const depItem of dependRaw) {
            if (typeof depItem !== 'string') continue;
            const parsedDep = parseVlnv(depItem);
            if (parsedDep) depend.push(parsedDep);
        }
        const filesRaw = Array.isArray(fsRaw.files) ? fsRaw.files : [];
        const files = [];
        for (const fileItem of filesRaw) {
            const norm = normalizeCoreFileEntry(fileItem, coreDir, defaultIncludePath);
            if (norm) files.push(norm);
        }
        filesets[fsName] = {
            name: fsName,
            depend,
            files,
            fileType: typeof fsRaw.file_type === 'string' ? fsRaw.file_type : null,
            includePath: defaultIncludePath ? defaultIncludePath.replace(/\\/g, '/') : null
        };
    }

    const targets = {};
    const rawTargets = data && data.targets && typeof data.targets === 'object' ? data.targets : {};
    for (const [tName, tRaw] of Object.entries(rawTargets)) {
        if (!tRaw || typeof tRaw !== 'object') continue;
        const fsList = Array.isArray(tRaw.filesets)
            ? tRaw.filesets.map(stripConditionWrapper).filter(Boolean)
            : [];
        targets[tName] = {
            name: tName,
            filesets: fsList,
            toplevel: typeof tRaw.toplevel === 'string' ? tRaw.toplevel : null
        };
    }

    return {
        corePath: resolvedCore,
        coreDir,
        name: vlnv ? vlnv.raw : (typeof data?.name === 'string' ? data.name : ''),
        vlnv,
        filesets,
        targets
    };
}

// ---------- .f (filelist) & .xpr (Vivado project) Parsers ----------

function stripFilelistComments(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '/' && line[i + 1] === '/') return line.slice(0, i);
        if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    return line;
}

function unquoteToken(token) {
    const t = String(token || '').trim();
    if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
        return t.slice(1, -1);
    }
    return t;
}

function parseFilelist(text, filelistPath) {
    const resolvedPath = path.resolve(String(filelistPath || ''));
    const baseDir = path.dirname(resolvedPath);
    const includeDirs = [];
    const files = [];
    const seenDirs = new Set();
    const seenFiles = new Set();

    const addDir = rawDir => {
        const clean = unquoteToken(rawDir).trim();
        if (!clean) return;
        const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
        const key = normalizePathKey(abs);
        if (!seenDirs.has(key)) {
            seenDirs.add(key);
            includeDirs.push(abs);
        }
    };

    const addFile = rawFile => {
        const clean = unquoteToken(rawFile).trim();
        if (!clean) return;
        const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
        const key = normalizePathKey(abs);
        if (!seenFiles.has(key)) {
            seenFiles.add(key);
            files.push(abs);
        }
    };

    const tokens = [];
    for (const rawLine of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const code = stripFilelistComments(rawLine).trim();
        if (!code) continue;
        const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
        let m;
        while ((m = re.exec(code))) {
            tokens.push(m[1] ?? m[2] ?? m[3]);
        }
    }

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (/^\+incdir\+/i.test(tok)) {
            const rest = tok.slice('+incdir+'.length);
            if (!rest && i + 1 < tokens.length) {
                addDir(tokens[++i]);
                continue;
            }
            const wholeAbs = path.isAbsolute(rest) ? path.resolve(rest) : path.resolve(baseDir, rest);
            if (rest.includes('+') && !isExistingDir(wholeAbs)) {
                for (const part of rest.split('+')) addDir(part);
            } else {
                addDir(rest);
            }
            continue;
        }
        if (/^-(?:incdir|I)$/i.test(tok) && i + 1 < tokens.length) {
            addDir(tokens[++i]);
            continue;
        }
        if (/^-I.+/.test(tok)) {
            addDir(tok.slice(2));
            continue;
        }
        if (/^[-+]/.test(tok)) {
            if (/^-(?:f|F|y|v)$/i.test(tok) && i + 1 < tokens.length) i++;
            continue;
        }
        if (/\.(?:v|vh|sv|svh)$/i.test(tok)) addFile(tok);
    }

    return {filelistPath: resolvedPath, baseDir, includeDirs, files};
}

function decodeXmlEntities(value) {
    return String(value || '')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function parseXprFile(text, xprPath) {
    const resolvedXpr = path.resolve(String(xprPath || ''));
    const pprDir = path.dirname(resolvedXpr);
    const projectName = path.basename(resolvedXpr, path.extname(resolvedXpr));
    const psrcDir = path.join(pprDir, `${projectName}.srcs`);
    const includeDirs = [];
    const files = [];
    const seenDirs = new Set();
    const seenFiles = new Set();

    const expandXprPath = raw => {
        let s = decodeXmlEntities(raw).trim();
        if (!s) return '';
        s = s.replace(/\$PPRDIR/gi, pprDir).replace(/\$PSRCDIR/gi, psrcDir);
        return path.isAbsolute(s) ? path.resolve(s) : path.resolve(pprDir, s);
    };

    const addDir = raw => {
        const expanded = expandXprPath(raw);
        if (!expanded) return;
        const key = normalizePathKey(expanded);
        if (!seenDirs.has(key)) {
            seenDirs.add(key);
            includeDirs.push(expanded);
        }
    };

    const optionRe = /<(?:Option|Attr)\b[^>]*\bName\s*=\s*["']([^"']+)["'][^>]*\bVal\s*=\s*["']([^"']*)["'][^>]*\/?>/gi;
    let match;
    while ((match = optionRe.exec(String(text || '')))) {
        const optName = match[1];
        const rawVal = decodeXmlEntities(match[2]).trim();
        if (!rawVal) continue;
        if (/^(?:Verilog_?)?IncludeDirs$/i.test(optName)) {
            const chunks = rawVal.includes(';') ? rawVal.split(';') : [rawVal];
            for (const chunk of chunks) {
                const trimmed = chunk.trim();
                if (!trimmed) continue;
                const expanded = expandXprPath(trimmed);
                if (trimmed.includes(' ') && !isExistingDir(expanded)) {
                    for (const sub of trimmed.split(/\s+/)) addDir(sub);
                } else {
                    addDir(trimmed);
                }
            }
        }
    }

    const fileBlockRe = /<File\b[^>]*\bPath\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/File>/gi;
    while ((match = fileBlockRe.exec(String(text || '')))) {
        const absFile = expandXprPath(match[1]);
        if (!absFile) continue;
        const key = normalizePathKey(absFile);
        if (!seenFiles.has(key)) {
            seenFiles.add(key);
            files.push(absFile);
        }
        if (/Name\s*=\s*["']IsGlobalInclude["'][^>]*Val\s*=\s*["']1["']/i.test(match[2])) {
            addDir(path.dirname(absFile));
        }
    }

    return {xprPath: resolvedXpr, pprDir, includeDirs, files};
}

// ---------- Workspace Scanning & Symlink Protection ----------

function isUnsafeBroadRoot(dirPath) {
    if (!dirPath) return true;
    const resolved = path.resolve(dirPath);
    if (path.dirname(resolved) === resolved) return true; // filesystem root (C:\, E:\, /)
    const key = normalizePathKey(resolved);
    if (key === normalizePathKey(os.tmpdir())) return true;
    if (key === normalizePathKey(os.homedir())) return true;
    return false;
}

function hasEscapingSymlink(filePath) {
    const resolved = path.resolve(filePath);
    const parsed = path.parse(resolved);
    const rest = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    let current = parsed.root;
    for (const part of rest) {
        current = path.join(current, part);
        try {
            const lst = fs.lstatSync(current);
            if (lst.isSymbolicLink()) {
                const realTarget = safeRealpath(current);
                const realParent = safeRealpath(path.dirname(current)) || path.dirname(current);
                if (!realTarget || !isPathInside(realTarget, realParent)) return true;
            }
        } catch {
            return true;
        }
    }
    return false;
}

function inferWorkspaceRoots(fromFile) {
    if (!fromFile) return {roots: [], allowRecursiveScan: false};
    const fromDir = path.dirname(path.resolve(fromFile));
    let dir = fromDir;
    const tmpDirKey = normalizePathKey(os.tmpdir());
    const homeDirKey = normalizePathKey(os.homedir());

    for (let depth = 0; depth < 12; depth++) {
        const dirKey = normalizePathKey(dir);
        if (dirKey === tmpDirKey || dirKey === homeDirKey || path.dirname(dir) === dir) break;
        if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'fusesoc.conf'))) {
            return {roots: [dir], allowRecursiveScan: true};
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return {roots: [fromDir], allowRecursiveScan: false};
}

function rankAffinity(fromFile, candidatePath) {
    const srcParts = path.dirname(path.resolve(fromFile)).split(/[\\/]+/).filter(Boolean);
    const dstParts = path.dirname(path.resolve(candidatePath)).split(/[\\/]+/).filter(Boolean);
    const cmp = process.platform === 'win32'
        ? (a, b) => a.toLowerCase() === b.toLowerCase()
        : (a, b) => a === b;
    let lca = 0;
    while (lca < srcParts.length && lca < dstParts.length && cmp(srcParts[lca], dstParts[lca])) {
        lca++;
    }
    const distance = (srcParts.length - lca) + (dstParts.length - lca);
    return {lca, distance};
}

function sortByAffinity(fromFile, candidates) {
    if (!fromFile || candidates.length <= 1) return candidates.slice();
    return candidates
        .map(candidate => ({candidate, ...rankAffinity(fromFile, candidate)}))
        .sort((a, b) => {
            if (b.lca !== a.lca) return b.lca - a.lca;
            if (a.distance !== b.distance) return a.distance - b.distance;
            return a.candidate.localeCompare(b.candidate);
        })
        .map(item => item.candidate);
}

function scanWorkspaceTrees(workspaceRoots, options = {}) {
    const extraExclude = new Set((options.excludeDirs || []).map(d => String(d).toLowerCase()));
    const followExternalSymlinks = Boolean(options.followExternalSymlinks);
    const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0 ? Math.trunc(options.maxFiles) : 50000;
    const corePaths = [];
    const filelistPaths = [];
    const xprPaths = [];
    const filesByBasename = new Map();
    const visitedDirs = new Set();
    let scannedFiles = 0;

    const addBasename = filePath => {
        const key = path.basename(filePath).toLowerCase();
        const list = filesByBasename.get(key) || [];
        list.push(filePath);
        filesByBasename.set(key, list);
    };

    const roots = (workspaceRoots || [])
        .map(r => path.resolve(String(r)))
        .filter(r => isExistingDir(r) && !isUnsafeBroadRoot(r));
    const realRoots = roots.map(r => safeRealpath(r) || r);

    for (let rIdx = 0; rIdx < roots.length && scannedFiles < maxFiles; rIdx++) {
        const root = roots[rIdx];
        const realRoot = realRoots[rIdx];
        const stack = [root];
        const startReal = safeRealpath(root);
        if (startReal) visitedDirs.add(normalizePathKey(startReal));

        while (stack.length && scannedFiles < maxFiles) {
            const currentDir = stack.pop();
            let entries;
            try {
                entries = fs.readdirSync(currentDir, {withFileTypes: true});
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (scannedFiles >= maxFiles) break;
                const name = entry.name;
                const fullPath = path.join(currentDir, name);
                if (entry.isSymbolicLink()) {
                    const realTarget = safeRealpath(fullPath);
                    if (!realTarget) continue;
                    if (!followExternalSymlinks && !isPathInside(realTarget, realRoot)) continue;
                    const stat = safeFileStat(realTarget);
                    if (!stat) continue;
                    if (stat.isDirectory()) {
                        if (isExcludedDirName(name) || extraExclude.has(name.toLowerCase())) continue;
                        const realKey = normalizePathKey(realTarget);
                        if (visitedDirs.has(realKey)) continue;
                        visitedDirs.add(realKey);
                        stack.push(fullPath);
                        continue;
                    }
                    if (!stat.isFile()) continue;
                } else if (entry.isDirectory()) {
                    if (isExcludedDirName(name) || extraExclude.has(name.toLowerCase())) continue;
                    const realTarget = safeRealpath(fullPath);
                    if (!realTarget) continue;
                    const realKey = normalizePathKey(realTarget);
                    if (visitedDirs.has(realKey)) continue;
                    visitedDirs.add(realKey);
                    stack.push(fullPath);
                    continue;
                } else if (!entry.isFile()) {
                    continue;
                }

                const ext = path.extname(name).toLowerCase();
                scannedFiles++;
                if (ext === '.core') corePaths.push(fullPath);
                else if (ext === '.f') filelistPaths.push(fullPath);
                else if (ext === '.xpr') xprPaths.push(fullPath);
                else if (RTL_INCLUDE_EXTS.has(ext)) addBasename(fullPath);
            }
        }
    }

    return {corePaths, filelistPaths, xprPaths, filesByBasename};
}

// ---------- Path Expansion & Resolver Core ----------

function selectWorkspaceRootForFile(fromFile, workspaceRoots) {
    if (!workspaceRoots || !workspaceRoots.length) return '';
    if (!fromFile) return workspaceRoots[0];
    const resolvedFrom = path.resolve(fromFile);
    let best = '';
    for (const root of workspaceRoots) {
        if (isPathInside(resolvedFrom, root) && root.length > best.length) best = root;
    }
    return best || workspaceRoots[0];
}

function expandConfiguredIncludePaths(rawPaths, fromFile, workspaceRoots) {
    const out = [];
    const seen = new Set();
    const pushDir = dir => {
        if (!dir) return;
        const resolved = path.resolve(dir);
        const key = normalizePathKey(resolved);
        if (!seen.has(key)) {
            seen.add(key);
            out.push(resolved);
        }
    };
    const fromDir = fromFile ? path.dirname(path.resolve(fromFile)) : '';
    const primaryRoot = selectWorkspaceRootForFile(fromFile, workspaceRoots);
    const roots = workspaceRoots && workspaceRoots.length
        ? [primaryRoot, ...workspaceRoots.filter(r => normalizePathKey(r) !== normalizePathKey(primaryRoot))]
        : [];

    for (const raw of rawPaths || []) {
        const entry = String(raw || '').trim();
        if (!entry) continue;
        if (/\$\{workspaceFolder\}/i.test(entry)) {
            const expandedRoots = roots.length ? roots : (fromDir ? [fromDir] : []);
            for (const root of expandedRoots) {
                const replaced = entry.replace(/\$\{workspaceFolder\}/gi, root);
                pushDir(replaced);
            }
            continue;
        }
        if (path.isAbsolute(entry)) {
            pushDir(entry);
            continue;
        }
        for (const root of roots) pushDir(path.resolve(root, entry));
        if (fromDir) pushDir(path.resolve(fromDir, entry));
    }
    return out;
}

function selectBestCoreMatch(depVlnv, candidates) {
    if (!candidates || !candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    const sorted = candidates.slice().sort((a, b) => {
        const aExact = depVlnv.version && a.vlnv?.version === depVlnv.version ? 1 : 0;
        const bExact = depVlnv.version && b.vlnv?.version === depVlnv.version ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
        return compareVersions(b.vlnv?.version, a.vlnv?.version);
    });
    return sorted[0];
}

function activeFilesetNamesForCore(core, fromFile) {
    const allNames = Object.keys(core.filesets || {});
    if (!allNames.length) return [];
    const matched = [];
    if (fromFile) {
        const fromKey = normalizePathKey(fromFile);
        for (const fsName of allNames) {
            if (core.filesets[fsName].files.some(f => normalizePathKey(f.absPath) === fromKey)) {
                matched.push(fsName);
            }
        }
    }
    const ordered = [];
    const pushFs = name => {
        if (core.filesets[name] && !ordered.includes(name)) ordered.push(name);
    };
    for (const name of matched) pushFs(name);
    for (const target of Object.values(core.targets || {})) {
        if (matched.length && target.filesets.some(name => matched.includes(name))) {
            for (const name of target.filesets) pushFs(name);
        }
    }
    if (core.targets?.default) {
        for (const name of core.targets.default.filesets) pushFs(name);
    }
    pushFs('rtl');
    for (const name of allNames) pushFs(name);
    return ordered;
}

function resolveCandidateFile(baseDir, normalizedTarget, workspaceRoots, followExternalSymlinks) {
    const candidate = path.resolve(baseDir, normalizedTarget);
    if (!isExistingFile(candidate)) return null;
    if (!followExternalSymlinks && workspaceRoots && workspaceRoots.length) {
        const realTarget = safeRealpath(candidate);
        if (!realTarget) return null;
        const lexicalInsideRoot = workspaceRoots.some(r => isPathInside(candidate, r));
        if (lexicalInsideRoot) {
            const insideRealRoot = workspaceRoots.some(r => isPathInside(realTarget, safeRealpath(r) || r));
            if (!insideRealRoot) return null;
        }
    }
    return candidate;
}

function createIncludeResolver(defaultOptions = {}) {
    const parsedCores = new Map();
    const parsedFilelists = new Map();
    const parsedXprs = new Map();
    const scanCache = new Map();

    function getCachedParsed(cacheMap, filePath, parserFn) {
        const resolved = path.resolve(filePath);
        const stat = safeFileStat(resolved);
        if (!stat || !stat.isFile()) return null;
        const key = normalizePathKey(resolved);
        const cached = cacheMap.get(key);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.data;
        }
        try {
            const text = fs.readFileSync(resolved, 'utf8');
            const data = parserFn(text, resolved);
            cacheMap.set(key, {mtimeMs: stat.mtimeMs, size: stat.size, data});
            return data;
        } catch {
            return null;
        }
    }

    function loadCore(corePath) {
        return getCachedParsed(parsedCores, corePath, parseCoreFile);
    }

    function loadFilelist(filelistPath) {
        return getCachedParsed(parsedFilelists, filelistPath, parseFilelist);
    }

    function loadXpr(xprPath) {
        return getCachedParsed(parsedXprs, xprPath, parseXprFile);
    }

    function resolveWorkspaceContext(fromFile, options) {
        const explicitArray = Array.isArray(options.workspaceRoots)
            ? options.workspaceRoots
            : (Array.isArray(defaultOptions.workspaceRoots) ? defaultOptions.workspaceRoots : null);
        const explicitSingle = options.workspaceRoot || defaultOptions.workspaceRoot || null;
        const raw = explicitArray !== null ? explicitArray : (explicitSingle ? [explicitSingle] : null);

        if (raw !== null) {
            const cleaned = [];
            const seen = new Set();
            for (const r of raw) {
                if (!r) continue;
                const resolved = path.resolve(String(r));
                const key = normalizePathKey(resolved);
                if (!seen.has(key) && isExistingDir(resolved) && !isUnsafeBroadRoot(resolved)) {
                    seen.add(key);
                    cleaned.push(resolved);
                }
            }
            const allowScan = options.scanWorkspace !== false
                && defaultOptions.scanWorkspace !== false
                && cleaned.length > 0;
            return {roots: cleaned, allowRecursiveScan: allowScan, hasExplicitRoots: true};
        }

        const inferred = inferWorkspaceRoots(fromFile);
        const allowScan = options.scanWorkspace !== false
            && defaultOptions.scanWorkspace !== false
            && inferred.allowRecursiveScan;
        return {roots: inferred.roots, allowRecursiveScan: allowScan, hasExplicitRoots: false};
    }

    function emptyWorkspaceScan() {
        return {
            corePaths: [],
            filelistPaths: [],
            xprPaths: [],
            filesByBasename: new Map(),
            allCores: [],
            coresByVln: new Map(),
            coresByName: new Map()
        };
    }

    function getWorkspaceScan(roots, options, allowRecursiveScan = true) {
        if (!allowRecursiveScan || !roots || !roots.length) return emptyWorkspaceScan();
        const extraExclude = options.excludeDirs || defaultOptions.excludeDirs || [];
        const followExternalSymlinks = options.followExternalSymlinks ?? defaultOptions.followExternalSymlinks ?? false;
        const rawMax = options.maxFiles ?? defaultOptions.maxFiles;
        const maxFiles = Number.isFinite(rawMax) && rawMax > 0 ? Math.trunc(rawMax) : 50000;
        const key = JSON.stringify({
            roots: roots.map(normalizePathKey).sort(),
            exclude: extraExclude.map(x => String(x).toLowerCase()).sort(),
            followExternalSymlinks: Boolean(followExternalSymlinks),
            maxFiles
        });
        if (scanCache.has(key)) return scanCache.get(key);

        const scanned = scanWorkspaceTrees(roots, {
            excludeDirs: extraExclude,
            followExternalSymlinks,
            maxFiles
        });

        const coresByVln = new Map();
        const coresByName = new Map();
        const allCores = [];
        for (const corePath of scanned.corePaths) {
            const core = loadCore(corePath);
            if (!core) continue;
            allCores.push(core);
            if (core.vlnv) {
                const vlnList = coresByVln.get(core.vlnv.vln) || [];
                vlnList.push(core);
                coresByVln.set(core.vlnv.vln, vlnList);
                const nameKey = core.vlnv.name.toLowerCase();
                const nameList = coresByName.get(nameKey) || [];
                nameList.push(core);
                coresByName.set(nameKey, nameList);
            }
        }

        const entry = {
            ...scanned,
            allCores,
            coresByVln,
            coresByName
        };
        scanCache.set(key, entry);
        return entry;
    }

    function findNearestCore(filePath, options = {}) {
        if (!filePath) return null;
        const ctx = resolveWorkspaceContext(filePath, options);
        const roots = ctx.roots;
        let dir = path.dirname(path.resolve(filePath));
        const maxLevels = ctx.hasExplicitRoots ? 16 : 6;
        for (let depth = 0; depth < maxLevels; depth++) {
            if (isUnsafeBroadRoot(dir)) break;
            try {
                const entries = fs.readdirSync(dir, {withFileTypes: true});
                const coreEntries = entries
                    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.core'))
                    .sort((a, b) => a.name.localeCompare(b.name));
                if (coreEntries.length) {
                    return loadCore(path.join(dir, coreEntries[0].name));
                }
            } catch {
                break;
            }
            if (ctx.hasExplicitRoots && roots.some(r => normalizePathKey(r) === normalizePathKey(dir))) break;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
        return null;
    }

    function collectCoreIncludeEntries(fromFile, roots, options, allowRecursiveScan = true) {
        const nearest = findNearestCore(fromFile, options);
        if (!nearest) return [];
        const scan = getWorkspaceScan(roots, options, allowRecursiveScan);
        const visited = new Set();
        const queue = [{core: nearest, filesetNames: activeFilesetNamesForCore(nearest, fromFile)}];
        const collected = [];
        const seenDirs = new Set();

        while (queue.length) {
            const {core, filesetNames} = queue.shift();
            const coreKey = normalizePathKey(core.corePath);
            if (visited.has(coreKey)) continue;
            visited.add(coreKey);

            for (const fsName of filesetNames) {
                const fsObj = core.filesets[fsName];
                if (!fsObj) continue;
                for (const fileEntry of fsObj.files) {
                    if (!fileEntry.absIncludeDir) continue;
                    const dirKey = normalizePathKey(fileEntry.absIncludeDir);
                    if (!seenDirs.has(dirKey)) {
                        seenDirs.add(dirKey);
                        collected.push({
                            dir: fileEntry.absIncludeDir,
                            corePath: core.corePath,
                            vlnv: core.name
                        });
                    }
                }
                for (const dep of fsObj.depend) {
                    const candidates = scan.coresByVln.get(dep.vln)
                        || scan.coresByName.get(dep.name.toLowerCase())
                        || [];
                    const depCore = selectBestCoreMatch(dep, candidates);
                    if (depCore && !visited.has(normalizePathKey(depCore.corePath))) {
                        queue.push({
                            core: depCore,
                            filesetNames: activeFilesetNamesForCore(depCore, null)
                        });
                    }
                }
            }
        }
        return collected;
    }

    function collectProjectIncludeEntries(fromFile, roots, options, allowRecursiveScan = true) {
        const scan = getWorkspaceScan(roots, options, allowRecursiveScan);
        const fromKey = fromFile ? normalizePathKey(fromFile) : '';
        const filelistEntries = [];
        for (const flPath of scan.filelistPaths) {
            const parsed = loadFilelist(flPath);
            if (!parsed || !parsed.includeDirs.length) continue;
            const containsFrom = Boolean(fromKey && parsed.files.some(f => normalizePathKey(f) === fromKey));
            const affinity = fromFile ? rankAffinity(fromFile, flPath) : {lca: 0, distance: 0};
            filelistEntries.push({parsed, containsFrom, ...affinity});
        }
        filelistEntries.sort((a, b) => {
            if (b.containsFrom !== a.containsFrom) return b.containsFrom - a.containsFrom;
            if (b.lca !== a.lca) return b.lca - a.lca;
            if (a.distance !== b.distance) return a.distance - b.distance;
            return a.parsed.filelistPath.localeCompare(b.parsed.filelistPath);
        });

        const xprEntries = [];
        for (const xpPath of scan.xprPaths) {
            const parsed = loadXpr(xpPath);
            if (!parsed || !parsed.includeDirs.length) continue;
            const containsFrom = Boolean(fromKey && parsed.files.some(f => normalizePathKey(f) === fromKey));
            const affinity = fromFile ? rankAffinity(fromFile, xpPath) : {lca: 0, distance: 0};
            xprEntries.push({parsed, containsFrom, ...affinity});
        }
        xprEntries.sort((a, b) => {
            if (b.containsFrom !== a.containsFrom) return b.containsFrom - a.containsFrom;
            if (b.lca !== a.lca) return b.lca - a.lca;
            if (a.distance !== b.distance) return a.distance - b.distance;
            return a.parsed.xprPath.localeCompare(b.parsed.xprPath);
        });

        return {filelistEntries, xprEntries, scan};
    }

    function resolveFromBasenameIndex(normalizedTarget, fromFile, roots, options, scan, allowRecursiveScan = true) {
        const targetBase = path.basename(normalizedTarget).toLowerCase();
        const hasSubpath = normalizedTarget.includes('/');
        const extraExclude = new Set((options.excludeDirs || defaultOptions.excludeDirs || []).map(x => String(x).toLowerCase()));
        const followExternalSymlinks = options.followExternalSymlinks ?? defaultOptions.followExternalSymlinks ?? false;
        const externalIndex = options.filesByBasename || defaultOptions.filesByBasename;

        let rawCandidates = [];
        if (externalIndex) {
            if (externalIndex instanceof Map) {
                rawCandidates = externalIndex.get(targetBase)
                    || externalIndex.get(path.basename(normalizedTarget))
                    || [];
                if (!rawCandidates.length) {
                    for (const [k, v] of externalIndex.entries()) {
                        if (String(k).toLowerCase() === targetBase) {
                            rawCandidates.push(...(Array.isArray(v) ? v : [v]));
                        }
                    }
                }
            } else if (typeof externalIndex === 'object') {
                for (const [k, v] of Object.entries(externalIndex)) {
                    if (k.toLowerCase() === targetBase) {
                        rawCandidates.push(...(Array.isArray(v) ? v : [v]));
                    }
                }
            }
        } else {
            const usedScan = scan || getWorkspaceScan(roots, options, allowRecursiveScan);
            rawCandidates = usedScan.filesByBasename.get(targetBase) || [];
        }

        const realRoots = (roots || []).map(r => safeRealpath(r) || r);
        const filtered = [];
        const seen = new Set();
        for (const item of rawCandidates) {
            const p = typeof item === 'string' ? item : (item?.fsPath || item?.path || '');
            if (!p) continue;
            const resolved = path.resolve(p);
            const key = normalizePathKey(resolved);
            if (seen.has(key)) continue;
            seen.add(key);
            if (isExcludedPath(resolved, extraExclude)) continue;
            if (hasSubpath) {
                const normSlash = resolved.replace(/\\/g, '/').toLowerCase();
                const suffix = '/' + normalizedTarget.toLowerCase().replace(/^(\.\/)+/, '');
                if (!normSlash.endsWith(suffix)) continue;
            }
            if (!isExistingFile(resolved)) continue;
            if (!followExternalSymlinks) {
                const realTarget = safeRealpath(resolved);
                if (!realTarget) continue;
                if (realRoots.length) {
                    if (!realRoots.some(rr => isPathInside(realTarget, rr))) continue;
                } else if (hasEscapingSymlink(resolved)) {
                    continue;
                }
            }
            filtered.push(resolved);
        }
        if (!filtered.length) return null;
        const ranked = sortByAffinity(fromFile, filtered);
        const best = ranked[0];
        let includeDir = path.dirname(best);
        if (hasSubpath) {
            const cleanSub = normalizedTarget.replace(/^(\.\/)+/, '');
            const depth = cleanSub.split('/').length - 1;
            let base = path.dirname(best);
            for (let i = 0; i < depth; i++) base = path.dirname(base);
            includeDir = base;
        }
        return {
            filePath: best,
            includeDir,
            source: 'basename',
            via: null
        };
    }

    function resolveInclude(targetOrEntry, fromFile, options = {}) {
        const rawTarget = typeof targetOrEntry === 'string' ? targetOrEntry : targetOrEntry?.target;
        const quote = typeof targetOrEntry === 'object' && targetOrEntry ? (targetOrEntry.quote || '"') : '"';
        const cleanTarget = String(rawTarget || '').trim();
        if (!cleanTarget) return null;
        const normalizedTarget = cleanTarget.replace(/\\/g, '/');
        const followExternalSymlinks = options.followExternalSymlinks ?? defaultOptions.followExternalSymlinks ?? false;
        const ctx = resolveWorkspaceContext(fromFile, options);
        const roots = ctx.roots;
        const allowRecursiveScan = ctx.allowRecursiveScan;

        // 1) Relative to current file directory (or direct absolute path)
        if (path.isAbsolute(cleanTarget)) {
            if (isExistingFile(cleanTarget)) {
                const resolved = path.resolve(cleanTarget);
                return {
                    filePath: resolved,
                    includeDir: path.dirname(resolved),
                    source: 'relative',
                    via: null,
                    target: cleanTarget,
                    quote
                };
            }
        } else if (fromFile) {
            const fromDir = path.dirname(path.resolve(fromFile));
            const hit = resolveCandidateFile(fromDir, normalizedTarget, roots, followExternalSymlinks);
            if (hit) {
                return {
                    filePath: hit,
                    includeDir: fromDir,
                    source: 'relative',
                    via: null,
                    target: cleanTarget,
                    quote
                };
            }
        }

        // 2) User-configured includePaths (never closes subsequent auto-discovery)
        const rawIncludePaths = options.includePaths ?? defaultOptions.includePaths ?? [];
        const expandedIncludePaths = expandConfiguredIncludePaths(rawIncludePaths, fromFile, roots);
        for (const incDir of expandedIncludePaths) {
            const hit = resolveCandidateFile(incDir, normalizedTarget, roots, true);
            if (hit) {
                return {
                    filePath: hit,
                    includeDir: incDir,
                    source: 'includePaths',
                    via: incDir,
                    target: cleanTarget,
                    quote
                };
            }
        }

        // 3) FuseSoC .core (nearest upward .core + recursive VLNV dependencies)
        const coreEntries = collectCoreIncludeEntries(fromFile, roots, options, allowRecursiveScan);
        for (const entry of coreEntries) {
            const hit = resolveCandidateFile(entry.dir, normalizedTarget, roots, followExternalSymlinks);
            if (hit) {
                return {
                    filePath: hit,
                    includeDir: entry.dir,
                    source: 'core',
                    via: entry.corePath,
                    vlnv: entry.vlnv,
                    target: cleanTarget,
                    quote
                };
            }
        }

        // 4) Workspace .f (+incdir+) and .xpr (IncludeDirs)
        const {filelistEntries, xprEntries, scan} = collectProjectIncludeEntries(fromFile, roots, options, allowRecursiveScan);
        for (const fl of filelistEntries) {
            for (const dir of fl.parsed.includeDirs) {
                const hit = resolveCandidateFile(dir, normalizedTarget, roots, followExternalSymlinks);
                if (hit) {
                    return {
                        filePath: hit,
                        includeDir: dir,
                        source: 'filelist',
                        via: fl.parsed.filelistPath,
                        target: cleanTarget,
                        quote
                    };
                }
            }
        }
        for (const xp of xprEntries) {
            for (const dir of xp.parsed.includeDirs) {
                const hit = resolveCandidateFile(dir, normalizedTarget, roots, followExternalSymlinks);
                if (hit) {
                    return {
                        filePath: hit,
                        includeDir: dir,
                        source: 'xpr',
                        via: xp.parsed.xprPath,
                        target: cleanTarget,
                        quote
                    };
                }
            }
        }

        // 5) Fallback: workspace basename index (excluding trash/deps/runs/gen, ranked by directory affinity)
        const fallbackHit = resolveFromBasenameIndex(normalizedTarget, fromFile, roots, options, scan, allowRecursiveScan);
        if (fallbackHit) {
            return {
                ...fallbackHit,
                target: cleanTarget,
                quote
            };
        }
        return null;
    }

    function collectIncludeDirsForFile(filePath, options = {}) {
        const dirs = [];
        const seen = new Set();
        const addDir = dir => {
            if (!dir) return;
            const resolved = path.resolve(dir);
            if (!isExistingDir(resolved)) return;
            const key = normalizePathKey(resolved);
            if (!seen.has(key)) {
                seen.add(key);
                dirs.push(resolved);
            }
        };

        const ctx = resolveWorkspaceContext(filePath, options);
        const roots = ctx.roots;
        const allowRecursiveScan = ctx.allowRecursiveScan;
        if (filePath && options.includeCurrentDir !== false) {
            addDir(path.dirname(path.resolve(filePath)));
        }

        // Priority 2: user-configured includePaths
        const rawIncludePaths = options.includePaths ?? defaultOptions.includePaths ?? [];
        for (const incDir of expandConfiguredIncludePaths(rawIncludePaths, filePath, roots)) {
            addDir(incDir);
        }

        // Priority 3: FuseSoC .core include dirs
        for (const entry of collectCoreIncludeEntries(filePath, roots, options, allowRecursiveScan)) {
            addDir(entry.dir);
        }

        // Priority 4: .f and .xpr include dirs
        const {filelistEntries, xprEntries} = collectProjectIncludeEntries(filePath, roots, options, allowRecursiveScan);
        for (const fl of filelistEntries) {
            for (const dir of fl.parsed.includeDirs) addDir(dir);
        }
        for (const xp of xprEntries) {
            for (const dir of xp.parsed.includeDirs) addDir(dir);
        }

        // Priority 5: resolve explicit `include directives inside filePath if still missing
        if (options.resolveDocumentIncludes !== false && (options.includeTargets || (filePath && isExistingFile(filePath)))) {
            let targets = options.includeTargets;
            if (!targets && filePath && isExistingFile(filePath)) {
                try {
                    const {parseRtlDocument} = require('./rtl-parser');
                    const text = options.text ?? fs.readFileSync(filePath, 'utf8');
                    targets = parseRtlDocument(text).includes;
                } catch {
                    targets = [];
                }
            }
            for (const item of targets || []) {
                const resolved = resolveInclude(item, filePath, options);
                if (resolved && resolved.includeDir) addDir(resolved.includeDir);
            }
        }

        return dirs;
    }

    function invalidate(changedPath) {
        if (!changedPath) {
            parsedCores.clear();
            parsedFilelists.clear();
            parsedXprs.clear();
            scanCache.clear();
            return;
        }
        const key = normalizePathKey(changedPath);
        parsedCores.delete(key);
        parsedFilelists.delete(key);
        parsedXprs.delete(key);
        scanCache.clear();
    }

    return {
        resolveInclude,
        collectIncludeDirsForFile,
        findNearestCore,
        loadCore,
        loadFilelist,
        loadXpr,
        invalidate
    };
}

function resolveInclude(targetOrEntry, fromFile, options = {}) {
    if (options && options.resolver) {
        return options.resolver.resolveInclude(targetOrEntry, fromFile, options);
    }
    return createIncludeResolver(options).resolveInclude(targetOrEntry, fromFile, options);
}

function collectIncludeDirsForFile(filePath, options = {}) {
    if (options && options.resolver) {
        return options.resolver.collectIncludeDirsForFile(filePath, options);
    }
    return createIncludeResolver(options).collectIncludeDirsForFile(filePath, options);
}

function buildWorkspaceIncludeIndex(workspaceRoots, options = {}) {
    const roots = (Array.isArray(workspaceRoots) ? workspaceRoots : [workspaceRoots])
        .filter(Boolean)
        .map(r => path.resolve(String(r)));
    const scanned = scanWorkspaceTrees(roots, options);
    const cores = scanned.corePaths.map(p => {
        try { return parseCoreFile(fs.readFileSync(p, 'utf8'), p); } catch { return null; }
    }).filter(Boolean);
    const filelists = scanned.filelistPaths.map(p => {
        try { return parseFilelist(fs.readFileSync(p, 'utf8'), p); } catch { return null; }
    }).filter(Boolean);
    const xprs = scanned.xprPaths.map(p => {
        try { return parseXprFile(fs.readFileSync(p, 'utf8'), p); } catch { return null; }
    }).filter(Boolean);
    return {
        roots,
        cores,
        filelists,
        xprs,
        filesByBasename: scanned.filesByBasename
    };
}

module.exports = {
    DEFAULT_EXCLUDE_DIRS,
    buildWorkspaceIncludeIndex,
    collectIncludeDirsForFile,
    createIncludeResolver,
    isExcludedDirName,
    isExcludedPath,
    parseCoreFile,
    parseFilelist,
    parseSimpleYaml,
    parseVlnv,
    parseXprFile,
    resolveInclude,
    vlnvKey
};

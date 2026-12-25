'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const rtlParser = require('../../../src/core/rtl/rtl-parser');
const {
    findModuleReferenceAtOffset,
    maskNonCode,
    qualifiedNameAtOffset
} = rtlParser;
const {createIncludeResolver, isExcludedDirName} = require('../../../src/core/rtl/include-resolver');
const {findVivadoPrimitiveSource, parseVendorMetadata} = require('../../../src/core/rtl/vendor-metadata');
const {declNames, parseDeclBody} = require('../../../src/core/formatter/interface-renderer');

const RTL_SELECTOR = ['verilog', 'systemverilog'];
const RTL_FILE_GLOB = '**/*.{v,vh,sv,svh}';
const VENDOR_METADATA_GLOB = '**/*.{xci,bd}';
const PROJECT_METADATA_GLOB = '**/*.{core,f,xpr}';
const DEFAULT_RTL_EXCLUDE_GLOB = '**/{.git,node_modules,.Xil,.xil,xsim.dir,work,*.gen,*.cache,*.ip_user_files,*.runs,99_垃圾堆,99_Trash}/**';
const HIERARCHY_VIEW_ID = 'otterFpgaHierarchy';

const INCLUDE_SOURCE_LABELS = {
    relative: '同目录相对路径',
    includePaths: '用户配置 includePaths',
    core: '.core 依赖',
    filelist: '+incdir+ 列表 (.f)',
    xpr: 'Vivado 工程 (.xpr)',
    basename: '工作区匹配'
};

const SYMBOL_KIND_LABELS = {
    module: 'module',
    package: 'package',
    interface: 'interface',
    modport: 'modport',
    function: 'function',
    task: 'task',
    parameter: 'parameter',
    localparam: 'localparam',
    define: '`define',
    typedef: 'typedef',
    enum_member: 'enum member',
    constant: 'const',
    input: 'input',
    output: 'output',
    inout: 'inout'
};

const MAX_DOC_PARSE_CACHE = 64;
const documentParseCache = new Map();

function clearDocumentParseCache() {
    documentParseCache.clear();
}

function getDocumentParseKey(document) {
    if (!document || !document.uri) return '__untitled__';
    const scheme = document.uri.scheme || 'file';
    const fileKey = uriFileKey(document.uri) || String(document.uri);
    const query = document.uri.query ? `?${document.uri.query}` : '';
    const fragment = document.uri.fragment ? `#${document.uri.fragment}` : '';
    return `${scheme}:${fileKey}${query}${fragment}`;
}

/**
 * Per-document LRU parse cache keyed by (uriFileKey, document.version) with
 * text-length/content fallback for mock documents without `.version`.
 */
function getParsedDocument(document, textOverride) {
    const text = typeof textOverride === 'string'
        ? textOverride
        : (document && typeof document.getText === 'function' ? document.getText() : '');
    if (!document) return rtlParser.parseRtlDocument(text);
    const key = getDocumentParseKey(document);
    const hasVersion = typeof document.version === 'number' && Number.isFinite(document.version);
    const cached = documentParseCache.get(key);
    const hit = cached && (hasVersion
        ? cached.hasVersion && cached.version === document.version && cached.textLength === text.length
        : !cached.hasVersion && cached.textLength === text.length && cached.text === text);
    if (hit) {
        documentParseCache.delete(key);
        documentParseCache.set(key, cached);
        return cached.structure;
    }
    const structure = rtlParser.parseRtlDocument(text);
    documentParseCache.delete(key);
    documentParseCache.set(key, {
        hasVersion,
        version: hasVersion ? document.version : undefined,
        textLength: text.length,
        text: hasVersion ? undefined : text,
        structure
    });
    if (documentParseCache.size > MAX_DOC_PARSE_CACHE) {
        const oldestKey = documentParseCache.keys().next().value;
        documentParseCache.delete(oldestKey);
    }
    return structure;
}

function isRtlDocument(document) {
    return !!document && RTL_SELECTOR.includes(document.languageId);
}

function isVendorMetadataDocument(document) {
    const filePath = document?.uri?.fsPath || document?.uri?.path || '';
    return ['.xci', '.bd'].includes(path.extname(filePath).toLowerCase());
}

function isProjectMetadataDocument(document) {
    const filePath = document?.uri?.fsPath || document?.uri?.path || '';
    return ['.core', '.f', '.xpr'].includes(path.extname(filePath).toLowerCase());
}

function getUriPath(uriOrPath) {
    if (!uriOrPath) return '';
    if (typeof uriOrPath === 'string') return uriOrPath;
    return uriOrPath.fsPath || uriOrPath.path || '';
}

function normalizePathKey(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return '';
    const resolved = path.resolve(raw);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function uriFileKey(uri) {
    const fsPath = getUriPath(uri);
    if (fsPath) return normalizePathKey(fsPath);
    return uri && typeof uri.toString === 'function' ? uri.toString() : '';
}

function toFileUri(filePath) {
    if (vscode.Uri && typeof vscode.Uri.file === 'function') {
        return vscode.Uri.file(filePath);
    }
    const normalized = String(filePath || '').replace(/\\/g, '/');
    return {
        scheme: 'file',
        fsPath: filePath,
        path: normalized.startsWith('/') ? normalized : `/${normalized}`,
        toString() { return `file:///${normalized.replace(/^\/+/, '')}`; }
    };
}

function isPathInside(candidate, root) {
    if (!candidate || !root) return false;
    const rel = path.relative(normalizePathKey(root), normalizePathKey(candidate));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getWorkspaceRoots() {
    const folders = vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders)
        ? vscode.workspace.workspaceFolders
        : [];
    return folders.map(folder => getUriPath(folder && folder.uri)).filter(Boolean);
}

function getConfiguredIncludePaths() {
    if (!vscode.workspace || typeof vscode.workspace.getConfiguration !== 'function') return [];
    const cfg = vscode.workspace.getConfiguration('verilogInstantiate');
    const raw = cfg && typeof cfg.get === 'function' ? cfg.get('includePaths', []) : [];
    return Array.isArray(raw) ? raw.map(item => String(item || '').trim()).filter(Boolean) : [];
}

function preExpandWorkspaceFolders(rawPaths, workspaceFolders) {
    if (!workspaceFolders || !workspaceFolders.length) return rawPaths;
    const expanded = [];
    for (const item of rawPaths) {
        if (/\$\{workspaceFolder\}/i.test(item)) {
            for (const root of workspaceFolders) {
                expanded.push(item.replace(/\$\{workspaceFolder\}/gi, root));
            }
        } else {
            expanded.push(item);
        }
    }
    return expanded;
}

function codeFenceLangForPath(filePath, fallbackLangId = 'systemverilog') {
    const lower = String(filePath || '').toLowerCase();
    if (lower.endsWith('.sv') || lower.endsWith('.svh')) return 'systemverilog';
    if (lower.endsWith('.v') || lower.endsWith('.vh')) return 'verilog';
    return fallbackLangId === 'verilog' ? 'verilog' : 'systemverilog';
}

function formatRelativeSourcePath(targetUri, sourceUri) {
    const targetPath = getUriPath(targetUri);
    if (!targetPath) return '';
    if (vscode.workspace && typeof vscode.workspace.asRelativePath === 'function') {
        try {
            const rel = vscode.workspace.asRelativePath(targetUri, false);
            if (rel && !path.isAbsolute(rel) && !rel.startsWith('..')) {
                return rel.replace(/\\/g, '/');
            }
        } catch {}
    }
    for (const root of getWorkspaceRoots()) {
        if (isPathInside(targetPath, root)) {
            return path.relative(root, targetPath).replace(/\\/g, '/');
        }
    }
    const sourcePath = getUriPath(sourceUri);
    if (sourcePath) {
        const rel = path.relative(path.dirname(path.resolve(sourcePath)), path.resolve(targetPath));
        if (rel && rel.split(/[\\/]/).filter(p => p === '..').length <= 4) {
            return rel.replace(/\\/g, '/');
        }
    }
    return targetPath.replace(/\\/g, '/');
}

function formatIncludeSourceLabel(hit) {
    if (!hit) return '';
    if (hit.source === 'core' && hit.vlnv) return `.core 依赖 (${hit.vlnv})`;
    return INCLUDE_SOURCE_LABELS[hit.source] || hit.source || '工作区';
}

function getIndexLimit() {
    const value = Number(
        vscode.workspace.getConfiguration('verilogInstantiate').get('workspaceIndexMaxFiles', 5000)
    );
    if (!Number.isFinite(value)) return 5000;
    return Math.min(50000, Math.max(100, Math.trunc(value)));
}

function getIndexExcludeGlob() {
    return vscode.workspace.getConfiguration('verilogInstantiate').get(
        'workspaceIndexExclude',
        DEFAULT_RTL_EXCLUDE_GLOB
    );
}

function getIndexMaxFileBytes() {
    const value = Number(
        vscode.workspace.getConfiguration('verilogInstantiate').get('workspaceIndexMaxFileSizeKB', 2048)
    );
    const sizeKB = Number.isFinite(value) ? Math.min(102400, Math.max(64, Math.trunc(value))) : 2048;
    return sizeKB * 1024;
}

function createPositionAt(text) {
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') lineStarts.push(i + 1);
    }
    return offset => {
        const clamped = Math.max(0, Math.min(text.length, offset | 0));
        let low = 0;
        let high = lineStarts.length - 1;
        while (low <= high) {
            const middle = (low + high) >> 1;
            if (lineStarts[middle] <= clamped) low = middle + 1;
            else high = middle - 1;
        }
        const line = Math.max(0, high);
        return new vscode.Position(line, clamped - lineStarts[line]);
    };
}

function asDefinition(uri, text, moduleInfo, positionAt = createPositionAt(text)) {
    return {
        name: moduleInfo.name,
        sourceKind: moduleInfo.sourceKind || 'rtl',
        uri,
        offset: moduleInfo.offset ?? moduleInfo.nameOffset,
        nameOffset: moduleInfo.nameOffset,
        endOffset: moduleInfo.endOffset,
        line: moduleInfo.line,
        col: moduleInfo.col,
        endLine: moduleInfo.endLine,
        namePosition: positionAt(moduleInfo.nameOffset),
        ports: (moduleInfo.ports || []).map(port => ({
            ...port,
            position: positionAt(port.nameOffset)
        })),
        parameters: (moduleInfo.parameters || []).map(param => ({
            ...param,
            namePosition: positionAt(param.nameOffset)
        })),
        instances: (moduleInfo.instances || []).map(instance => ({
            ...instance,
            typePosition: positionAt(instance.typeOffset),
            instancePosition: positionAt(instance.instanceNameOffset)
        }))
    };
}

function enrichSymbol(uri, filePath, fileKey, symbol, toPosition) {
    const nameOffset = symbol.nameOffset ?? symbol.offset ?? 0;
    const namePosition = toPosition
        ? toPosition(nameOffset)
        : new vscode.Position(Math.max(0, symbol.line || 0), Math.max(0, symbol.col || 0));
    const endPosition = new vscode.Position(namePosition.line, namePosition.character + (symbol.name ? symbol.name.length : 1));
    return {
        ...symbol,
        uri,
        fsPath: filePath,
        fileKey,
        nameOffset,
        namePosition,
        range: new vscode.Range(namePosition, endPosition)
    };
}

function enrichPackage(uri, filePath, fileKey, packageInfo, toPosition) {
    const symbols = (packageInfo.symbols || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition));
    const parameters = (packageInfo.parameters || []).map(parameter => ({
        ...parameter,
        uri,
        fsPath: filePath,
        namePosition: toPosition(parameter.nameOffset)
    }));
    if (!symbols.length && parameters.length) {
        for (const p of parameters) {
            symbols.push(enrichSymbol(uri, filePath, fileKey, {kind: 'parameter', ...p}, toPosition));
        }
    }
    return {
        name: packageInfo.name,
        uri,
        fsPath: filePath,
        fileKey,
        offset: packageInfo.offset,
        nameOffset: packageInfo.nameOffset,
        endOffset: packageInfo.endOffset,
        line: packageInfo.line,
        col: packageInfo.col,
        endLine: packageInfo.endLine,
        namePosition: toPosition(packageInfo.nameOffset),
        signature: `package ${packageInfo.name}`,
        parameters,
        typedefs: (packageInfo.typedefs || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        enumMembers: (packageInfo.enumMembers || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        functions: (packageInfo.functions || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        tasks: (packageInfo.tasks || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        constants: (packageInfo.constants || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        symbols
    };
}

function enrichInterface(uri, filePath, fileKey, ifaceInfo, toPosition) {
    return {
        name: ifaceInfo.name,
        uri,
        fsPath: filePath,
        fileKey,
        offset: ifaceInfo.offset,
        nameOffset: ifaceInfo.nameOffset,
        headerEnd: ifaceInfo.headerEnd,
        endOffset: ifaceInfo.endOffset,
        line: ifaceInfo.line,
        col: ifaceInfo.col,
        endLine: ifaceInfo.endLine,
        namePosition: toPosition(ifaceInfo.nameOffset),
        ports: (ifaceInfo.ports || []).map(port => ({
            ...port,
            position: toPosition(port.nameOffset)
        })),
        parameters: (ifaceInfo.parameters || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        modports: (ifaceInfo.modports || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        typedefs: (ifaceInfo.typedefs || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        enumMembers: (ifaceInfo.enumMembers || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        functions: (ifaceInfo.functions || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        tasks: (ifaceInfo.tasks || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition)),
        symbols: (ifaceInfo.symbols || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition))
    };
}

function sortDefinitions(definitions) {
    return definitions.sort((a, b) => {
        const nameOrder = a.name.localeCompare(b.name);
        if (nameOrder) return nameOrder;
        return a.uri.toString().localeCompare(b.uri.toString());
    });
}

function pathAffinity(sourceUri, targetUri) {
    const source = getUriPath(sourceUri).replace(/\\/g, '/').toLowerCase().split('/');
    const target = getUriPath(targetUri).replace(/\\/g, '/').toLowerCase().split('/');
    let score = 0;
    while (score < source.length && score < target.length && source[score] === target[score]) score++;
    return score;
}

function selectClosestDefinition(definitions, sourceUri) {
    if (!definitions || !definitions.length) return null;
    const rtlDefinitions = definitions.filter(definition => !definition.sourceKind || definition.sourceKind === 'rtl');
    const candidates = rtlDefinitions.length ? rtlDefinitions : definitions;
    let selected = candidates[0];
    let selectedScore = pathAffinity(sourceUri, selected.uri);
    for (let i = 1; i < candidates.length; i++) {
        const score = pathAffinity(sourceUri, candidates[i].uri);
        if (score > selectedScore) {
            selected = candidates[i];
            selectedScore = score;
        }
    }
    return selected;
}

function safeRealpath(targetPath) {
    try {
        return fs.realpathSync(targetPath);
    } catch {
        return null;
    }
}

function isSafePathUnderRoots(candidatePath, workspaceRoots) {
    if (!candidatePath || !workspaceRoots || !workspaceRoots.length) return true;
    const lexicalInside = workspaceRoots.some(root => isPathInside(candidatePath, root));
    if (!lexicalInside) return true;
    try {
        fs.lstatSync(candidatePath);
    } catch {
        return true;
    }
    const realCandidate = safeRealpath(candidatePath);
    if (!realCandidate) return false;
    return workspaceRoots.some(root => isPathInside(realCandidate, safeRealpath(root) || root));
}

function parseExcludeDirNames(glob) {
    const names = new Set();
    const raw = String(glob || '');
    const braceMatch = /\{([^}]+)\}/.exec(raw);
    const items = braceMatch ? braceMatch[1].split(',') : raw.split(',');
    for (const item of items) {
        const clean = item.replace(/[*?/\\{}]/g, '').trim();
        if (clean && !clean.startsWith('.')) names.add(clean.toLowerCase());
        else if (clean && clean.length > 1) names.add(clean.toLowerCase());
    }
    return [...names];
}

function isExcludedWorkspacePath(filePath, workspaceRoots, excludeDirs) {
    if (!filePath) return true;
    const matchingRoot = (workspaceRoots || []).find(root => isPathInside(filePath, root));
    if (matchingRoot) {
        const rel = path.relative(path.resolve(matchingRoot), path.resolve(filePath));
        const segments = rel.split(/[\\/]+/);
        for (let i = 0; i < segments.length - 1; i++) {
            const seg = segments[i];
            if (!seg || seg === '.') continue;
            if (isExcludedDirName(seg)) return true;
            if (excludeDirs && excludeDirs.has(seg.toLowerCase())) return true;
        }
        return false;
    }
    const rawSegments = String(filePath).split(/[\\/]+/);
    for (let i = 0; i < rawSegments.length - 1; i++) {
        const seg = rawSegments[i];
        if (!seg || seg === '.' || /^[A-Za-z]:$/.test(seg)) continue;
        if (isExcludedDirName(seg)) return true;
        if (excludeDirs && excludeDirs.has(seg.toLowerCase())) return true;
    }
    return false;
}

function buildIncludeResolverOptions(fromFile, index, extraOptions = {}) {
    const workspaceFolders = getWorkspaceRoots();
    const rawIncludePaths = extraOptions.includePaths ?? getConfiguredIncludePaths();
    const insideWorkspace = Boolean(fromFile && workspaceFolders.some(root => isPathInside(fromFile, root)));
    let workspaceRoots;
    if (insideWorkspace) {
        workspaceRoots = workspaceFolders;
    } else if (fromFile) {
        // Standalone file outside open workspace folders: scope discovery to its own directory
        // to prevent crawling up to disk roots.
        workspaceRoots = [path.dirname(path.resolve(fromFile))];
    } else {
        workspaceRoots = workspaceFolders;
    }
    const includePaths = insideWorkspace || !fromFile
        ? rawIncludePaths
        : preExpandWorkspaceFolders(rawIncludePaths, workspaceFolders);
    return {
        workspaceRoots,
        includePaths,
        filesByBasename: extraOptions.filesByBasename ?? index?.filesByBasename,
        maxFiles: getIndexLimit(),
        excludeDirs: parseExcludeDirNames(getIndexExcludeGlob()),
        followExternalSymlinks: false
    };
}

function resolveVirtualIndexedInclude(target, fromFile, index, workspaceRoots = getWorkspaceRoots()) {
    if (!index || !index.filesByBasename) return null;
    const normalizedTarget = String(target || '').trim().replace(/\\/g, '/');
    if (!normalizedTarget) return null;
    const baseKey = path.basename(normalizedTarget).toLowerCase();
    const candidates = index.filesByBasename.get(baseKey) || [];
    if (!candidates.length) return null;
    const fromDir = fromFile ? path.dirname(path.resolve(fromFile)) : '';
    const sameDir = [];
    const subpathMatches = [];
    const safeCandidates = [];
    for (const uri of candidates) {
        const candidatePath = getUriPath(uri);
        if (!candidatePath) continue;
        if (!isSafePathUnderRoots(candidatePath, workspaceRoots)) continue;
        safeCandidates.push({filePath: candidatePath, uri});
        if (fromDir && normalizePathKey(path.resolve(fromDir, normalizedTarget)) === normalizePathKey(candidatePath)) {
            sameDir.push({filePath: candidatePath, includeDir: fromDir, source: 'relative', via: null, uri});
        } else if (normalizedTarget.includes('/')) {
            const suffix = '/' + normalizedTarget.toLowerCase().replace(/^(\.\/)+/, '');
            if (candidatePath.replace(/\\/g, '/').toLowerCase().endsWith(suffix)) {
                subpathMatches.push({filePath: candidatePath, includeDir: path.dirname(candidatePath), source: 'basename', via: null, uri});
            }
        }
    }
    if (sameDir.length) return sameDir[0];
    if (subpathMatches.length) {
        subpathMatches.sort((a, b) => pathAffinity(toFileUri(fromFile), b.uri) - pathAffinity(toFileUri(fromFile), a.uri));
        return subpathMatches[0];
    }
    const sorted = safeCandidates
        .sort((a, b) => pathAffinity(toFileUri(fromFile), b.uri) - pathAffinity(toFileUri(fromFile), a.uri));
    if (!sorted.length) return null;
    return {
        filePath: sorted[0].filePath,
        includeDir: path.dirname(sorted[0].filePath),
        source: 'basename',
        via: null,
        uri: sorted[0].uri
    };
}

function resolveIncludeEntry(includeItem, fromUriOrPath, index, includeResolver, options = {}) {
    const target = typeof includeItem === 'string' ? includeItem : includeItem?.target;
    if (!target) return null;
    const fromFile = typeof fromUriOrPath === 'string'
        ? fromUriOrPath
        : getUriPath(fromUriOrPath);
    const resolverOptions = buildIncludeResolverOptions(fromFile, index, options);

    const resolver = includeResolver || createIncludeResolver();
    let hit = resolver.resolveInclude(includeItem, fromFile, resolverOptions);

    if (!hit && index?.filesByBasename) {
        hit = resolveVirtualIndexedInclude(target, fromFile, index, resolverOptions.workspaceRoots);
    }
    if (!hit || !hit.filePath) return null;
    if (!isSafePathUnderRoots(hit.filePath, resolverOptions.workspaceRoots) && hit.source !== 'includePaths') {
        return null;
    }

    const fileKey = normalizePathKey(hit.filePath);
    const indexedFile = index?.filesByPath?.get(fileKey);
    const uri = hit.uri || indexedFile?.uri || toFileUri(hit.filePath);
    return {
        ...hit,
        uri,
        fileKey
    };
}

const externalParsedCache = new Map();

function readExternalFileStructure(filePath) {
    if (!filePath) return null;
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) return null;
        const key = normalizePathKey(filePath);
        const cached = externalParsedCache.get(key);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.data;
        }
        const text = fs.readFileSync(filePath, 'utf8');
        const parsed = rtlParser.parseRtlDocument(text);
        const toPosition = createPositionAt(text);
        const uri = toFileUri(filePath);
        const symbols = (parsed.symbols || []).map(sym => enrichSymbol(uri, filePath, key, sym, toPosition));
        const data = {
            uri,
            fsPath: filePath,
            fileKey: key,
            languageId: codeFenceLangForPath(filePath),
            isHeaderFragment: isHeaderFragmentStructure(filePath, parsed),
            includes: parsed.includes || [],
            imports: parsed.imports || [],
            modules: parsed.modules || [],
            packages: parsed.packages || [],
            interfaces: parsed.interfaces || [],
            symbols,
            text
        };
        externalParsedCache.set(key, {mtimeMs: stat.mtimeMs, size: stat.size, data});
        return data;
    } catch {
        return null;
    }
}

function getOpenRtlDocumentByKey(fileKey) {
    const docs = vscode.workspace && Array.isArray(vscode.workspace.textDocuments)
        ? vscode.workspace.textDocuments
        : [];
    return docs.find(doc => doc && doc.uri && uriFileKey(doc.uri) === fileKey) || null;
}

function getFileDataForKey(fileKey, filePath, index) {
    const openDoc = getOpenRtlDocumentByKey(fileKey);
    if (openDoc && openDoc.isDirty && typeof openDoc.getText === 'function') {
        const text = openDoc.getText();
        const parsed = getParsedDocument(openDoc, text);
        const toPosition = typeof openDoc.positionAt === 'function'
            ? offset => openDoc.positionAt(offset)
            : createPositionAt(text);
        const docPath = getUriPath(openDoc.uri) || filePath;
        return {
            uri: openDoc.uri,
            fsPath: docPath,
            fileKey,
            languageId: openDoc.languageId || codeFenceLangForPath(docPath),
            isHeaderFragment: isHeaderFragmentStructure(docPath, parsed),
            includes: parsed.includes || [],
            imports: parsed.imports || [],
            modules: parsed.modules || [],
            packages: parsed.packages || [],
            interfaces: parsed.interfaces || [],
            symbols: (parsed.symbols || []).map(sym => enrichSymbol(openDoc.uri, docPath, fileKey, sym, toPosition)),
            text
        };
    }
    const indexed = index?.filesByPath?.get(fileKey);
    if (indexed) return indexed;
    if (filePath) return readExternalFileStructure(filePath);
    return null;
}

function isHeaderFragmentStructure(filePath, parsed) {
    if (!/\.(svh|vh)$/i.test(String(filePath || ''))) return false;
    return !((parsed.modules && parsed.modules.length)
        || (parsed.packages && parsed.packages.length)
        || (parsed.interfaces && parsed.interfaces.length));
}

function isHeaderFragment(filePath, textOrParsed) {
    if (!/\.(svh|vh)$/i.test(String(filePath || ''))) return false;
    const parsed = typeof textOrParsed === 'string' ? rtlParser.parseRtlDocument(textOrParsed) : textOrParsed;
    if (!parsed) return true;
    return isHeaderFragmentStructure(filePath, parsed);
}

function collectTransitiveIncludes(documentOrUri, structure, index, includeResolver) {
    const startUri = documentOrUri && documentOrUri.uri ? documentOrUri.uri : documentOrUri;
    const startKey = uriFileKey(startUri);
    const visited = new Set();
    if (startKey) visited.add(startKey);

    const results = [];
    const queue = [];

    const seedIncludes = structure?.includes || [];
    for (const inc of seedIncludes) {
        const hit = resolveIncludeEntry(inc, startUri, index, includeResolver);
        if (!hit || !hit.fileKey || visited.has(hit.fileKey)) continue;
        visited.add(hit.fileKey);
        const entry = {...hit, includeEntry: inc, direct: true, depth: 1};
        results.push(entry);
        queue.push(entry);
    }

    while (queue.length) {
        const current = queue.shift();
        const fileData = getFileDataForKey(current.fileKey, current.filePath, index);
        if (!fileData) continue;
        const childIncludes = fileData.includes || [];
        for (const inc of childIncludes) {
            const hit = resolveIncludeEntry(inc, current.uri || current.filePath, index, includeResolver);
            if (!hit || !hit.fileKey || visited.has(hit.fileKey)) continue;
            visited.add(hit.fileKey);
            const entry = {...hit, includeEntry: inc, direct: false, depth: current.depth + 1};
            results.push(entry);
            queue.push(entry);
        }
    }
    return results;
}

function formatDirectionHint(direction) {
    return direction.padEnd(6, '\u00a0');
}

function formatParameterHint() {
    return formatDirectionHint('param');
}

function continuationHintPositions(document, connection) {
    const start = document.positionAt(connection.expressionStart);
    const end = document.positionAt(connection.expressionEnd);
    const positions = [];
    for (let line = start.line + 1; line <= end.line; line++) {
        const lineText = document.lineAt(line).text;
        const limit = line === end.line ? Math.min(end.character, lineText.length) : lineText.length;
        const candidate = lineText.slice(0, limit);
        const code = candidate.replace(/\/\/.*$/, '');
        if (!/[A-Za-z0-9_$"'~!]/.test(code)) continue;
        const firstToken = /\S/.exec(candidate);
        if (firstToken) positions.push(new vscode.Position(line, firstToken.index));
    }
    return positions;
}

function appendConnectionHints(hints, document, range, connection, label, tooltip) {
    const position = document.positionAt(connection.expressionStart);
    if (range.contains(position)) {
        const hint = new vscode.InlayHint(position, label, vscode.InlayHintKind.Type);
        hint.paddingRight = true;
        hint.tooltip = tooltip;
        hints.push(hint);
    }
    for (const continuation of continuationHintPositions(document, connection)) {
        if (!range.contains(continuation)) continue;
        const continuationHint = new vscode.InlayHint(continuation, label, vscode.InlayHintKind.Type);
        continuationHint.paddingRight = true;
        continuationHint.tooltip = `${tooltip}（多行连接续行）`;
        hints.push(continuationHint);
    }
}

const MAX_PRIMITIVE_CACHE = 4096;

function removeFromGroupMap(map, key, predicate) {
    const group = map.get(key);
    if (!group) return;
    const next = group.filter(item => !predicate(item));
    if (next.length) map.set(key, next);
    else map.delete(key);
}

class WorkspaceModuleIndex {
    constructor(findXvlog, includeResolver = createIncludeResolver()) {
        this.cache = null;
        this.lastCache = null;
        this.buildPromise = null;
        this.updateChain = Promise.resolve();
        this.pendingUpdateCount = 0;
        this.generation = 0;
        this.findXvlog = findXvlog;
        this.includeResolver = includeResolver;
        this.primitiveSourceCache = new Map();
    }

    peek() {
        return this.cache || this.lastCache || null;
    }

    invalidate(changedPath, options = {}) {
        this.cache = null;
        if (options.clearStale) this.lastCache = null;
        this.generation++;
        if (this.includeResolver && typeof this.includeResolver.invalidate === 'function') {
            this.includeResolver.invalidate(changedPath);
        }
        if (changedPath) {
            externalParsedCache.delete(normalizePathKey(changedPath));
        } else {
            externalParsedCache.clear();
        }
    }

    _resolveVivadoPrimitiveCached(typeName, xvlogPath) {
        const cacheKey = `${xvlogPath || ''}::${typeName}`;
        if (this.primitiveSourceCache.has(cacheKey)) {
            return this.primitiveSourceCache.get(cacheKey);
        }
        const sourcePath = findVivadoPrimitiveSource(typeName, xvlogPath);
        if (this.primitiveSourceCache.size >= MAX_PRIMITIVE_CACHE) {
            const oldestKey = this.primitiveSourceCache.keys().next().value;
            this.primitiveSourceCache.delete(oldestKey);
        }
        this.primitiveSourceCache.set(cacheKey, sourcePath || null);
        return sourcePath || null;
    }

    _ensureBuildStarted() {
        const generation = this.generation;
        if (!this.buildPromise) {
            this.buildPromise = this.build().then(index => {
                if (this.generation === generation) {
                    this.cache = index;
                    this.lastCache = index;
                }
                return index;
            }).finally(() => {
                this.buildPromise = null;
            });
        }
        return {generation, promise: this.buildPromise};
    }

    async get(options = {}) {
        const allowStale = Boolean(options && options.allowStale);
        if (allowStale && !this.cache && this.lastCache) {
            this._ensureBuildStarted().promise.catch(() => {});
            return this.lastCache;
        }
        if (this.pendingUpdateCount > 0 && !allowStale) {
            await this.updateChain;
        }
        while (!this.cache) {
            const {generation, promise} = this._ensureBuildStarted();
            try {
                await promise;
            } catch (error) {
                if (this.generation === generation) throw error;
            }
            if (!this.cache && this.generation === generation) {
                throw new Error('Otter workspace index did not produce a result');
            }
        }
        return this.cache;
    }

    _parseFilePayload(uri, text, toPosition) {
        const filePath = getUriPath(uri);
        const fileKey = uriFileKey(uri);
        const metadata = parseVendorMetadata(text, filePath);
        const parsed = metadata
            ? {modules: [metadata], packages: [], interfaces: [], imports: [], includes: [], symbols: []}
            : rtlParser.parseRtlDocument(text);

        const fileModules = [];
        for (const moduleInfo of parsed.modules) {
            fileModules.push(asDefinition(uri, text, moduleInfo, toPosition));
        }
        const filePackages = (parsed.packages || [])
            .map(packageInfo => enrichPackage(uri, filePath, fileKey, packageInfo, toPosition));
        const fileInterfaces = (parsed.interfaces || [])
            .map(ifaceInfo => enrichInterface(uri, filePath, fileKey, ifaceInfo, toPosition));
        const fileSymbols = (parsed.symbols || [])
            .map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition));

        const fileRecord = !metadata && fileKey ? {
            uri,
            fsPath: filePath,
            fileKey,
            languageId: codeFenceLangForPath(filePath),
            isHeaderFragment: isHeaderFragmentStructure(filePath, parsed),
            includes: parsed.includes || [],
            imports: parsed.imports || [],
            modules: fileModules,
            packages: filePackages,
            interfaces: fileInterfaces,
            symbols: fileSymbols
        } : null;

        return {
            uri,
            filePath,
            fileKey,
            metadata,
            fileModules,
            filePackages,
            fileInterfaces,
            fileSymbols,
            fileRecord
        };
    }

    _removeFileFromIndex(index, fileKey) {
        if (!index || !fileKey) return {existed: false, oldFilePath: ''};
        const oldRecord = index.filesByPath.get(fileKey);
        const oldVendor = index.vendorByPath?.get(fileKey);
        if (!oldRecord && !oldVendor) return {existed: false, oldFilePath: ''};

        const oldFilePath = oldRecord?.fsPath || (oldVendor?.[0] ? getUriPath(oldVendor[0].uri) : '');
        const isSameFile = uri => uriFileKey(uri) === fileKey;

        const oldModules = oldRecord?.modules || oldVendor || [];
        if (oldModules.length) {
            index.definitions = index.definitions.filter(def => !isSameFile(def.uri));
            for (const mod of oldModules) {
                removeFromGroupMap(index.byName, mod.name, def => isSameFile(def.uri));
            }
        }

        if (oldRecord?.packages?.length) {
            index.packages = index.packages.filter(pkg => pkg.fileKey !== fileKey);
            for (const pkg of oldRecord.packages) {
                removeFromGroupMap(index.packagesByName, pkg.name, item => item.fileKey === fileKey);
                for (const param of pkg.parameters || []) {
                    removeFromGroupMap(index.parametersByName, param.name, hit => isSameFile(hit.uri));
                }
            }
        }

        if (oldRecord?.interfaces?.length) {
            index.interfaces = index.interfaces.filter(iface => iface.fileKey !== fileKey);
            for (const iface of oldRecord.interfaces) {
                removeFromGroupMap(index.interfacesByName, iface.name, item => item.fileKey === fileKey);
            }
        }

        index.symbolsByFile.delete(fileKey);
        index.filesByPath.delete(fileKey);
        if (index.vendorByPath) index.vendorByPath.delete(fileKey);

        if (oldFilePath) {
            const baseKey = path.basename(oldFilePath).toLowerCase();
            removeFromGroupMap(index.filesByBasename, baseKey, uri => isSameFile(uri));
        }

        const oldEdges = index.includeEdges.get(fileKey) || [];
        for (const edge of oldEdges) {
            if (!edge.fileKey) continue;
            const hosts = index.includedByFile.get(edge.fileKey);
            if (hosts) {
                hosts.delete(fileKey);
                if (!hosts.size) index.includedByFile.delete(edge.fileKey);
            }
        }
        index.includeEdges.delete(fileKey);

        return {existed: true, oldFilePath};
    }

    _updateIncludeEdgesForRecord(index, fileKey, fileRecord) {
        if (!index || !fileKey || !fileRecord) return;
        const oldEdges = index.includeEdges.get(fileKey) || [];
        for (const edge of oldEdges) {
            if (!edge.fileKey) continue;
            const hosts = index.includedByFile.get(edge.fileKey);
            if (hosts) {
                hosts.delete(fileKey);
                if (!hosts.size) index.includedByFile.delete(edge.fileKey);
            }
        }
        if (!fileRecord.includes?.length) {
            index.includeEdges.delete(fileKey);
            return;
        }
        const resolvedList = [];
        for (const inc of fileRecord.includes) {
            const hit = resolveIncludeEntry(inc, fileRecord.uri, index, this.includeResolver);
            if (!hit) continue;
            resolvedList.push({...hit, includeEntry: inc});
            if (hit.fileKey) {
                let hosts = index.includedByFile.get(hit.fileKey);
                if (!hosts) {
                    hosts = new Set();
                    index.includedByFile.set(hit.fileKey, hosts);
                }
                hosts.add(fileKey);
            }
        }
        if (resolvedList.length) index.includeEdges.set(fileKey, resolvedList);
        else index.includeEdges.delete(fileKey);
    }

    _refreshDependentIncludeEdges(index, targetFilePath) {
        if (!index || !targetFilePath) return;
        const targetBase = path.basename(targetFilePath).toLowerCase();
        for (const [hostKey, hostRecord] of index.filesByPath.entries()) {
            if (!hostRecord.includes?.length) continue;
            const mentionsTarget = hostRecord.includes.some(inc =>
                path.basename(String(inc.target || '').replace(/\\/g, '/')).toLowerCase() === targetBase
            );
            if (mentionsTarget) {
                this._updateIncludeEdgesForRecord(index, hostKey, hostRecord);
            }
        }
    }

    async _resolveMissingPrimitivesForModules(index, fileModules) {
        if (typeof this.findXvlog !== 'function' || !fileModules.length) return;
        const unresolvedTypes = new Set();
        for (const def of fileModules) {
            for (const inst of def.instances || []) {
                if (!index.byName.has(inst.typeName)) unresolvedTypes.add(inst.typeName);
            }
        }
        if (!unresolvedTypes.size) return;
        let xvlogPath = null;
        try { xvlogPath = this.findXvlog(); } catch (error) {
            console.warn('Otter Vivado primitive lookup unavailable:', error.message);
        }
        for (const typeName of unresolvedTypes) {
            const sourcePath = this._resolveVivadoPrimitiveCached(typeName, xvlogPath);
            if (!sourcePath) continue;
            try {
                const uri = toFileUri(sourcePath);
                const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                const moduleInfo = rtlParser.parseRtlDocument(text).modules.find(module => module.name === typeName);
                if (!moduleInfo) continue;
                const def = asDefinition(uri, text, {...moduleInfo, sourceKind: 'xilinx-primitive'});
                index.definitions.push(def);
                const group = index.byName.get(def.name) || [];
                group.push(def);
                index.byName.set(def.name, group);
            } catch (error) {
                console.warn('Otter Vivado primitive skipped:', sourcePath, error.message);
            }
        }
    }

    _applyPayloadToIndex(index, payload) {
        const {uri, filePath, fileKey, metadata, fileModules, filePackages, fileInterfaces, fileSymbols, fileRecord} = payload;
        if (!metadata && filePath && isSafePathUnderRoots(filePath, getWorkspaceRoots())) {
            const baseKey = path.basename(filePath).toLowerCase();
            const group = index.filesByBasename.get(baseKey) || [];
            if (!group.some(existing => uriFileKey(existing) === fileKey)) {
                group.push(uri);
                index.filesByBasename.set(baseKey, group);
            }
        }

        for (const def of fileModules) {
            index.definitions.push(def);
            const group = index.byName.get(def.name) || [];
            group.push(def);
            index.byName.set(def.name, group);
        }

        for (const pkg of filePackages) {
            index.packages.push(pkg);
            const group = index.packagesByName.get(pkg.name) || [];
            group.push(pkg);
            index.packagesByName.set(pkg.name, group);
            for (const parameter of pkg.parameters || []) {
                const hits = index.parametersByName.get(parameter.name) || [];
                hits.push({
                    packageName: pkg.name,
                    uri: pkg.uri,
                    namePosition: parameter.namePosition
                });
                index.parametersByName.set(parameter.name, hits);
            }
        }

        for (const iface of fileInterfaces) {
            index.interfaces.push(iface);
            const group = index.interfacesByName.get(iface.name) || [];
            group.push(iface);
            index.interfacesByName.set(iface.name, group);
        }

        if (fileKey) {
            index.symbolsByFile.set(fileKey, fileSymbols);
            if (fileRecord) {
                index.filesByPath.set(fileKey, fileRecord);
                this._updateIncludeEdgesForRecord(index, fileKey, fileRecord);
            } else if (metadata && index.vendorByPath) {
                index.vendorByPath.set(fileKey, fileModules);
            }
        }
    }

    _enqueueIncrementalTask(fn) {
        this.pendingUpdateCount++;
        const next = this.updateChain.then(fn, fn).finally(() => {
            this.pendingUpdateCount = Math.max(0, this.pendingUpdateCount - 1);
        });
        this.updateChain = next.catch(() => {});
        return next;
    }

    updateFile(uriOrPath, options = {}) {
        if (!uriOrPath) return Promise.resolve();
        const uri = typeof uriOrPath === 'string' ? toFileUri(uriOrPath) : uriOrPath;
        const changedPath = getUriPath(uri);
        const fileKey = uriFileKey(uri);
        if (this.includeResolver && typeof this.includeResolver.invalidate === 'function') {
            this.includeResolver.invalidate(changedPath);
        }
        if (fileKey) externalParsedCache.delete(fileKey);
        if (!this.cache || this.buildPromise) {
            if (this.buildPromise) this.invalidate(changedPath);
            return Promise.resolve();
        }
        const expectedGen = this.generation;
        const targetCache = this.cache;
        return this._enqueueIncrementalTask(async () => {
            if (this.generation !== expectedGen || this.cache !== targetCache) return;
            const excludeDirs = new Set(parseExcludeDirNames(getIndexExcludeGlob()));
            const roots = getWorkspaceRoots();
            const docArg = options.document || null;
            const openDoc = docArg || getOpenRtlDocumentByKey(fileKey);
            const shouldCheckDiskExclusion = !openDoc;
            if (shouldCheckDiskExclusion && changedPath && (isExcludedWorkspacePath(changedPath, roots, excludeDirs) || !isSafePathUnderRoots(changedPath, roots))) {
                const removed = this._removeFileFromIndex(targetCache, fileKey);
                if (removed.existed) {
                    targetCache.fileCount = Math.max(0, (targetCache.fileCount || 0) - 1);
                    this._refreshDependentIncludeEdges(targetCache, removed.oldFilePath);
                }
                return;
            }

            let text;
            let toPosition;
            if (docArg && typeof docArg.getText === 'function') {
                text = docArg.getText();
                toPosition = typeof docArg.positionAt === 'function' ? offset => docArg.positionAt(offset) : createPositionAt(text);
            } else if (openDoc && openDoc.isDirty && typeof openDoc.getText === 'function') {
                text = openDoc.getText();
                toPosition = typeof openDoc.positionAt === 'function' ? offset => openDoc.positionAt(offset) : createPositionAt(text);
            } else {
                try {
                    const stat = await vscode.workspace.fs.stat(uri);
                    if (stat.size > getIndexMaxFileBytes()) {
                        const removed = this._removeFileFromIndex(targetCache, fileKey);
                        if (removed.existed) {
                            targetCache.fileCount = Math.max(0, (targetCache.fileCount || 0) - 1);
                            this._refreshDependentIncludeEdges(targetCache, removed.oldFilePath);
                        }
                        return;
                    }
                    text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                    toPosition = createPositionAt(text);
                } catch {
                    if (openDoc && typeof openDoc.getText === 'function') {
                        text = openDoc.getText();
                        toPosition = typeof openDoc.positionAt === 'function' ? offset => openDoc.positionAt(offset) : createPositionAt(text);
                    } else {
                        const removed = this._removeFileFromIndex(targetCache, fileKey);
                        if (removed.existed) {
                            targetCache.fileCount = Math.max(0, (targetCache.fileCount || 0) - 1);
                            this._refreshDependentIncludeEdges(targetCache, removed.oldFilePath);
                        }
                        return;
                    }
                }
            }

            if (this.generation !== expectedGen || this.cache !== targetCache) return;
            const payload = this._parseFilePayload(uri, text, toPosition);
            const removed = this._removeFileFromIndex(targetCache, fileKey);
            this._applyPayloadToIndex(targetCache, payload);
            await this._resolveMissingPrimitivesForModules(targetCache, payload.fileModules);
            if (this.generation !== expectedGen || this.cache !== targetCache) return;
            sortDefinitions(targetCache.definitions);
            if (!removed.existed) {
                targetCache.fileCount = (targetCache.fileCount || 0) + 1;
                this._refreshDependentIncludeEdges(targetCache, changedPath);
            }
            this.lastCache = targetCache;
        });
    }

    removeFile(uriOrPath) {
        if (!uriOrPath) return Promise.resolve();
        const uri = typeof uriOrPath === 'string' ? toFileUri(uriOrPath) : uriOrPath;
        const changedPath = getUriPath(uri);
        const fileKey = uriFileKey(uri);
        if (this.includeResolver && typeof this.includeResolver.invalidate === 'function') {
            this.includeResolver.invalidate(changedPath);
        }
        if (fileKey) externalParsedCache.delete(fileKey);
        if (!this.cache || this.buildPromise) {
            if (this.buildPromise) this.invalidate(changedPath);
            return Promise.resolve();
        }
        const expectedGen = this.generation;
        const targetCache = this.cache;
        return this._enqueueIncrementalTask(async () => {
            if (this.generation !== expectedGen || this.cache !== targetCache) return;
            const removed = this._removeFileFromIndex(targetCache, fileKey);
            if (removed.existed) {
                targetCache.fileCount = Math.max(0, (targetCache.fileCount || 0) - 1);
                this._refreshDependentIncludeEdges(targetCache, removed.oldFilePath || changedPath);
                this.lastCache = targetCache;
            }
        });
    }

    async build() {
        const uriMap = new Map();
        const files = await vscode.workspace.findFiles(RTL_FILE_GLOB, getIndexExcludeGlob(), getIndexLimit());
        for (const uri of files) uriMap.set(uri.toString(), uri);
        const metadataFiles = await vscode.workspace.findFiles(
            VENDOR_METADATA_GLOB,
            getIndexExcludeGlob(),
            getIndexLimit()
        );
        for (const uri of metadataFiles) uriMap.set(uri.toString(), uri);
        const openDocuments = new Map();
        for (const document of vscode.workspace.textDocuments) {
            if (!isRtlDocument(document)) continue;
            uriMap.set(document.uri.toString(), document.uri);
            openDocuments.set(document.uri.toString(), document);
        }

        const definitions = [];
        const packages = [];
        const interfaces = [];
        const filesByBasename = new Map();
        const filesByPath = new Map();
        const vendorByPath = new Map();
        const symbolsByFile = new Map();
        let skippedLargeFileCount = 0;
        const uris = [...uriMap.values()].sort((a, b) => a.toString().localeCompare(b.toString()));

        for (const uri of uris) {
            try {
                const document = openDocuments.get(uri.toString());
                if (!document) {
                    const stat = await vscode.workspace.fs.stat(uri);
                    if (stat.size > getIndexMaxFileBytes()) {
                        skippedLargeFileCount++;
                        continue;
                    }
                }
                const text = document
                    ? document.getText()
                    : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                const toPosition = document ? offset => document.positionAt(offset) : createPositionAt(text);
                const filePath = getUriPath(uri);
                const fileKey = uriFileKey(uri);
                const metadata = parseVendorMetadata(text, filePath);
                const parsed = metadata
                    ? {modules: [metadata], packages: [], interfaces: [], imports: [], includes: [], symbols: []}
                    : (document ? getParsedDocument(document, text) : rtlParser.parseRtlDocument(text));

                if (!metadata && filePath && isSafePathUnderRoots(filePath, getWorkspaceRoots())) {
                    const baseKey = path.basename(filePath).toLowerCase();
                    const group = filesByBasename.get(baseKey) || [];
                    group.push(uri);
                    filesByBasename.set(baseKey, group);
                }

                const fileModules = [];
                for (const moduleInfo of parsed.modules) {
                    const def = asDefinition(uri, text, moduleInfo, toPosition);
                    definitions.push(def);
                    fileModules.push(def);
                }

                const filePackages = [];
                for (const packageInfo of parsed.packages || []) {
                    const enriched = enrichPackage(uri, filePath, fileKey, packageInfo, toPosition);
                    packages.push(enriched);
                    filePackages.push(enriched);
                }

                const fileInterfaces = [];
                for (const ifaceInfo of parsed.interfaces || []) {
                    const enriched = enrichInterface(uri, filePath, fileKey, ifaceInfo, toPosition);
                    interfaces.push(enriched);
                    fileInterfaces.push(enriched);
                }

                const fileSymbols = (parsed.symbols || []).map(sym => enrichSymbol(uri, filePath, fileKey, sym, toPosition));
                if (fileKey) {
                    symbolsByFile.set(fileKey, fileSymbols);
                    if (!metadata) {
                        filesByPath.set(fileKey, {
                            uri,
                            fsPath: filePath,
                            fileKey,
                            languageId: codeFenceLangForPath(filePath),
                            isHeaderFragment: isHeaderFragmentStructure(filePath, parsed),
                            includes: parsed.includes || [],
                            imports: parsed.imports || [],
                            modules: fileModules,
                            packages: filePackages,
                            interfaces: fileInterfaces,
                            symbols: fileSymbols
                        });
                    } else {
                        vendorByPath.set(fileKey, fileModules);
                    }
                }
            } catch (error) {
                console.warn('Otter workspace index skipped:', uri.toString(), error.message);
            }
        }

        const knownNames = new Set(definitions.map(definition => definition.name));
        if (typeof this.findXvlog === 'function') {
            const unresolvedTypes = new Set();
            for (const definition of definitions) {
                for (const instance of definition.instances) {
                    if (!knownNames.has(instance.typeName)) unresolvedTypes.add(instance.typeName);
                }
            }
            let xvlogPath = null;
            try { xvlogPath = this.findXvlog(); } catch (error) {
                console.warn('Otter Vivado primitive lookup unavailable:', error.message);
            }
            for (const typeName of unresolvedTypes) {
                const sourcePath = this._resolveVivadoPrimitiveCached(typeName, xvlogPath);
                if (!sourcePath) continue;
                try {
                    const uri = toFileUri(sourcePath);
                    const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                    const moduleInfo = rtlParser.parseRtlDocument(text).modules.find(module => module.name === typeName);
                    if (!moduleInfo) continue;
                    definitions.push(asDefinition(uri, text, {
                        ...moduleInfo,
                        sourceKind: 'xilinx-primitive'
                    }));
                    knownNames.add(typeName);
                } catch (error) {
                    console.warn('Otter Vivado primitive skipped:', sourcePath, error.message);
                }
            }
        }

        sortDefinitions(definitions);
        const byName = new Map();
        for (const definition of definitions) {
            const group = byName.get(definition.name) || [];
            group.push(definition);
            byName.set(definition.name, group);
        }

        const packagesByName = new Map();
        const parametersByName = new Map();
        for (const packageInfo of packages) {
            const group = packagesByName.get(packageInfo.name) || [];
            group.push(packageInfo);
            packagesByName.set(packageInfo.name, group);
            for (const parameter of packageInfo.parameters) {
                const hits = parametersByName.get(parameter.name) || [];
                hits.push({
                    packageName: packageInfo.name,
                    uri: packageInfo.uri,
                    namePosition: parameter.namePosition
                });
                parametersByName.set(parameter.name, hits);
            }
        }

        const interfacesByName = new Map();
        for (const iface of interfaces) {
            const group = interfacesByName.get(iface.name) || [];
            group.push(iface);
            interfacesByName.set(iface.name, group);
        }

        const includeEdges = new Map();
        const includedByFile = new Map();
        const partialIndex = {filesByBasename, filesByPath};
        for (const [fileKey, fileRecord] of filesByPath.entries()) {
            if (!fileRecord.includes.length) continue;
            const resolvedList = [];
            for (const inc of fileRecord.includes) {
                const hit = resolveIncludeEntry(inc, fileRecord.uri, partialIndex, this.includeResolver);
                if (!hit) continue;
                resolvedList.push({...hit, includeEntry: inc});
                if (hit.fileKey) {
                    let hosts = includedByFile.get(hit.fileKey);
                    if (!hosts) {
                        hosts = new Set();
                        includedByFile.set(hit.fileKey, hosts);
                    }
                    hosts.add(fileKey);
                }
            }
            if (resolvedList.length) includeEdges.set(fileKey, resolvedList);
        }

        return {
            definitions,
            byName,
            packages,
            packagesByName,
            parametersByName,
            interfaces,
            interfacesByName,
            filesByBasename,
            filesByPath,
            vendorByPath,
            symbolsByFile,
            includeEdges,
            includedByFile,
            fileCount: uris.length,
            skippedLargeFileCount
        };
    }
}

function definitionLocations(definitions) {
    return definitions.map(definition => new vscode.Location(definition.uri, definition.namePosition));
}

function parameterLocation(hit) {
    return new vscode.Location(hit.uri, hit.namePosition);
}

function selectImportedParameter(hits, structure, sourceUri) {
    const importedHits = hits.filter(hit => (structure.imports || []).some(item =>
        item.packageName === hit.packageName && (item.symbol === '*' || item.symbol === hit.name)
    ));
    if (importedHits.length) return selectClosestDefinition(importedHits, sourceUri);
    return selectClosestDefinition(hits, sourceUri);
}

function findIncludeAtPosition(structure, position) {
    for (const inc of structure?.includes || []) {
        if (position.line === inc.line
            && position.character >= inc.startCol
            && position.character <= inc.endCol) {
            return inc;
        }
    }
    return null;
}

function findPackageSymbol(pkg, symbolName) {
    if (!pkg || !symbolName) return null;
    if (Array.isArray(pkg.symbols) && pkg.symbols.length) {
        const hit = pkg.symbols.find(item => item.name === symbolName);
        if (hit) return hit;
    }
    const param = (pkg.parameters || []).find(item => item.name === symbolName);
    if (param) return {kind: 'parameter', ...param};
    return null;
}

function findDotQualifiedAtOffset(text, offset) {
    if (offset < 0 || offset >= text.length) return null;
    let start = offset;
    let end = offset;
    if (!/[A-Za-z0-9_$]/.test(text[offset])) {
        if (offset > 0 && /[A-Za-z0-9_$]/.test(text[offset - 1])) start = offset - 1;
        else return null;
    }
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--;
    while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end++;
    const rightWord = text.slice(start, end);
    if (!rightWord || !/^[A-Za-z_]/.test(rightWord)) return null;

    let cursor = start;
    while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
    if (cursor > 0 && text[cursor - 1] === '.') {
        cursor--;
        while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
        const leftEnd = cursor;
        while (cursor > 0 && /[A-Za-z0-9_$]/.test(text[cursor - 1])) cursor--;
        const leftWord = text.slice(cursor, leftEnd);
        if (leftWord && /^[A-Za-z_]/.test(leftWord)) {
            return {leftWord, rightWord, onRight: true};
        }
    }

    cursor = end;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (text[cursor] === '.') {
        cursor++;
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
        const rStart = cursor;
        while (cursor < text.length && /[A-Za-z0-9_$]/.test(text[cursor])) cursor++;
        const memberWord = text.slice(rStart, cursor);
        if (memberWord && /^[A-Za-z_]/.test(memberWord)) {
            return {leftWord: rightWord, rightWord: memberWord, onRight: false};
        }
    }
    return null;
}

function findConnectionPortAtOffset(structure, offset) {
    for (const moduleInfo of structure?.modules || []) {
        for (const instance of moduleInfo.instances || []) {
            for (const conn of [...(instance.connections || []), ...(instance.parameterConnections || [])]) {
                if (conn.wildcard) continue;
                const end = conn.portNameOffset + conn.portName.length;
                if (offset >= conn.portNameOffset && offset <= end) {
                    return {instance, connection: conn};
                }
            }
        }
    }
    return null;
}

function collectAllImports(document, structure, index, includeResolver) {
    const imports = [...(structure?.imports || [])];
    const transitive = collectTransitiveIncludes(document, structure, index, includeResolver);
    for (const inc of transitive) {
        const fileData = getFileDataForKey(inc.fileKey, inc.filePath, index);
        if (fileData && Array.isArray(fileData.imports)) {
            imports.push(...fileData.imports);
        }
    }
    return {imports, transitive};
}

function findWordAtPosition(document, position) {
    const wr = document.getWordRangeAtPosition(position, /[\w`$]+/);
    if (!wr) return null;
    const raw = document.getText(wr);
    if (!raw) return null;
    const isMacro = raw.startsWith('`');
    const word = isMacro ? raw.slice(1) : raw;
    if (!word || /^\d+$/.test(word)) return null;
    return {range: wr, raw, word, isMacro};
}

function isOffsetInsideRoutine(structure, offset) {
    if (!structure || offset == null) return false;
    return (structure.symbols || []).some(
        sym => (sym.kind === 'function' || sym.kind === 'task')
            && sym.offset != null
            && sym.endOffset != null
            && offset >= sym.offset
            && offset <= sym.endOffset
    );
}

function findPortInStructures(document, structure, word, declPos) {
    if (!structure || !word) return null;
    const declOffset = typeof document.offsetAt === 'function' ? document.offsetAt(declPos) : null;
    if (isOffsetInsideRoutine(structure, declOffset)) return null;
    const containers = [...(structure.modules || []), ...(structure.interfaces || [])];
    const enclosing = declOffset != null
        ? containers.find(c => c.offset != null && c.endOffset != null && declOffset >= c.offset && declOffset <= c.endOffset)
        : null;
    const searchOrder = enclosing ? [enclosing, ...containers.filter(c => c !== enclosing)] : containers;
    for (const container of searchOrder) {
        const ports = container.ports || [];
        const lineMatch = ports.find(p => p.name === word && p.nameOffset != null && document.positionAt(p.nameOffset).line === declPos.line);
        if (lineMatch) return lineMatch;
        if (container === enclosing) {
            const nameMatch = ports.find(p => p.name === word);
            if (nameMatch) return nameMatch;
        }
    }
    return null;
}

function resolveLocalDeclarationKind(document, structure, word, declPos, matchedSym) {
    if (matchedSym?.kind) {
        return {kind: matchedSym.kind, symbol: matchedSym};
    }
    const declOffset = typeof document.offsetAt === 'function' ? document.offsetAt(declPos) : null;
    if (isOffsetInsideRoutine(structure, declOffset)) {
        return {kind: 'local', symbol: null};
    }
    const matchedPort = findPortInStructures(document, structure, word, declPos);
    if (matchedPort?.direction) {
        return {kind: matchedPort.direction, symbol: matchedPort};
    }
    if (typeof document.lineAt === 'function') {
        const rawLine = document.lineAt(declPos.line).text || '';
        let masked = scanLineTokens(rawLine).maskedCode;
        if (typeof document.getText === 'function' && typeof document.offsetAt === 'function') {
            const lineStart = document.offsetAt(new vscode.Position(declPos.line, 0));
            const maskedDoc = maskNonCode(document.getText());
            if (lineStart >= 0 && lineStart + rawLine.length <= maskedDoc.length) {
                masked = maskedDoc.slice(lineStart, lineStart + rawLine.length);
            }
        }
        const startCol = findItemStartColOnLine(masked, declPos.character);
        const itemSegment = masked.slice(startCol).replace(/\(\*[\s\S]*?\*\)/g, ' ').trimStart();
        const dirMatch = /^(input|output|inout)\b/.exec(itemSegment);
        if (dirMatch) {
            return {kind: dirMatch[1], symbol: null};
        }
    }
    return {kind: 'local', symbol: null};
}

function buildPackageTarget(selectedPackage, symbolName) {
    const sym = findPackageSymbol(selectedPackage, symbolName);
    if (sym) {
        const pos = sym.namePosition || selectedPackage.namePosition;
        return {
            kind: sym.kind || 'parameter',
            name: sym.name,
            symbol: sym,
            container: selectedPackage,
            uri: selectedPackage.uri,
            position: pos,
            locations: [new vscode.Location(selectedPackage.uri, pos)]
        };
    }
    return {
        kind: 'package',
        name: selectedPackage.name,
        symbol: selectedPackage,
        uri: selectedPackage.uri,
        position: selectedPackage.namePosition,
        locations: [new vscode.Location(selectedPackage.uri, selectedPackage.namePosition)]
    };
}

function buildInterfaceDotTarget(selectedIface, dotRef) {
    if (dotRef.onRight) {
        const modport = (selectedIface.modports || []).find(mp => mp.name === dotRef.rightWord);
        if (modport) {
            return {
                kind: 'modport',
                name: modport.name,
                symbol: modport,
                container: selectedIface,
                uri: selectedIface.uri,
                position: modport.namePosition,
                locations: [new vscode.Location(selectedIface.uri, modport.namePosition)]
            };
        }
        return null;
    }
    return {
        kind: 'interface',
        name: selectedIface.name,
        symbol: selectedIface,
        uri: selectedIface.uri,
        position: selectedIface.namePosition,
        locations: [new vscode.Location(selectedIface.uri, selectedIface.namePosition)]
    };
}

async function resolveSymbolTarget(document, position, moduleIndex, findLocalDefinition, includeResolver, options = {}) {
    const text = document.getText();
    const structure = options.structure || getParsedDocument(document, text);
    const offset = document.offsetAt(position);

    let cachedIndex = null;
    const getIndex = async () => {
        if (cachedIndex) return cachedIndex;
        if (!moduleIndex) return null;
        cachedIndex = options.allowStale
            ? await moduleIndex.get({allowStale: true})
            : await moduleIndex.get();
        return cachedIndex;
    };
    const peekIndex = () => {
        if (cachedIndex) return cachedIndex;
        if (!moduleIndex) return null;
        if (typeof moduleIndex.peek === 'function') return moduleIndex.peek();
        return moduleIndex.cache || null;
    };

    // 1. Highest priority: cursor on `include "..." or `include <...>
    const includeItem = findIncludeAtPosition(structure, position);
    if (includeItem) {
        const fastIndex = peekIndex() || {filesByBasename: new Map()};
        let hit = resolveIncludeEntry(includeItem, document.uri, fastIndex, includeResolver);
        if (!hit) {
            const index = await getIndex();
            if (index) hit = resolveIncludeEntry(includeItem, document.uri, index, includeResolver);
        }
        if (!hit) return null;
        return {
            kind: 'include',
            includeHit: hit,
            includeItem,
            locations: [new vscode.Location(hit.uri, new vscode.Position(0, 0))],
            range: new vscode.Range(
                new vscode.Position(includeItem.line, includeItem.startCol),
                new vscode.Position(includeItem.line, includeItem.endCol)
            )
        };
    }

    // 2. Qualified pkg::sym lookup (check local packages first before awaiting workspace index)
    const qualified = qualifiedNameAtOffset(text, offset);
    if (qualified && qualified.packageName) {
        const localPkgs = (structure.packages || [])
            .filter(p => p.name === qualified.packageName)
            .map(p => enrichPackage(document.uri, getUriPath(document.uri), uriFileKey(document.uri), p, off => document.positionAt(off)));
        if (localPkgs.length) {
            const selectedLocal = selectClosestDefinition(localPkgs, document.uri);
            const localHit = selectedLocal && findPackageSymbol(selectedLocal, qualified.symbolName);
            if (localHit) {
                return buildPackageTarget(selectedLocal, qualified.symbolName);
            }
        }
        const index = await getIndex();
        const wsPkgs = (index?.packagesByName && index.packagesByName.get(qualified.packageName)) || [];
        const selectedPackage = selectClosestDefinition([...localPkgs, ...wsPkgs], document.uri);
        if (selectedPackage) {
            return buildPackageTarget(selectedPackage, qualified.symbolName);
        }
    }

    // 3. Interface / modport (iface.modport) - check local interfaces first
    const dotRef = findDotQualifiedAtOffset(text, offset);
    let dotCheckedWorkspace = false;
    if (dotRef) {
        const localIfaces = (structure.interfaces || [])
            .filter(i => i.name === dotRef.leftWord)
            .map(i => enrichInterface(document.uri, getUriPath(document.uri), uriFileKey(document.uri), i, off => document.positionAt(off)));
        if (localIfaces.length) {
            const selectedLocalIface = selectClosestDefinition(localIfaces, document.uri);
            const localDotHit = selectedLocalIface && buildInterfaceDotTarget(selectedLocalIface, dotRef);
            if (localDotHit) return localDotHit;
        }
        // Check workspace interfaces only if already cached or cursor is on `.member` (modport)
        const readyIndex = peekIndex();
        if (readyIndex || dotRef.onRight) {
            const index = readyIndex || await getIndex();
            dotCheckedWorkspace = true;
            const wsIfaces = (index?.interfacesByName && index.interfacesByName.get(dotRef.leftWord)) || [];
            const selectedIface = selectClosestDefinition([...localIfaces, ...wsIfaces], document.uri);
            if (selectedIface) {
                const wsDotHit = buildInterfaceDotTarget(selectedIface, dotRef);
                if (wsDotHit) return wsDotHit;
            }
        }
    }

    // 4. Module / interface instantiation (type or instance name) & named port connection
    // Check local structure first; only await workspace index if cursor actually hits an instantiation or `.port(...)`
    const reference = findModuleReferenceAtOffset(structure, offset);
    if (reference) {
        const index = await getIndex();
        const modDefs = index?.byName?.get(reference.typeName) || [];
        const ifaceDefs = index?.interfacesByName?.get(reference.typeName) || [];
        const allDefs = [...modDefs, ...ifaceDefs];
        if (allDefs.length) {
            const closest = selectClosestDefinition(allDefs, document.uri);
            return {
                kind: ifaceDefs.length && !modDefs.length ? 'interface' : 'module',
                name: reference.typeName,
                definition: closest,
                uri: closest.uri,
                position: closest.namePosition,
                locations: definitionLocations(allDefs)
            };
        }
    }

    const connPort = findConnectionPortAtOffset(structure, offset);
    if (connPort) {
        const index = await getIndex();
        const modDefs = index?.byName?.get(connPort.instance.typeName) || [];
        const targetDef = selectClosestDefinition(modDefs, document.uri);
        if (targetDef) {
            const port = (targetDef.ports || []).find(p => p.name === connPort.connection.portName)
                || (targetDef.parameters || []).find(p => p.name === connPort.connection.portName);
            const pos = port && (port.position || port.namePosition);
            if (pos) {
                return {
                    kind: port.direction || 'parameter',
                    name: port.name,
                    symbol: port,
                    uri: targetDef.uri,
                    position: pos,
                    locations: [new vscode.Location(targetDef.uri, pos)]
                };
            }
        }
    }

    // 5. Local declaration inside current file (fast path BEFORE awaiting workspace index!)
    const wordInfo = findWordAtPosition(document, position);
    const local = findLocalDefinition ? findLocalDefinition(document, position, {structure}) : null;
    if (local) {
        const localPos = local.range.start;
        const matchedSym = (structure.symbols || []).find(s => s.name === wordInfo?.word && s.line === localPos.line) || null;
        const resolvedLocal = resolveLocalDeclarationKind(document, structure, wordInfo?.word, localPos, matchedSym);
        return {
            kind: resolvedLocal.kind,
            name: wordInfo?.word || '',
            symbol: resolvedLocal.symbol,
            uri: document.uri,
            position: localPos,
            locations: local,
            isLocal: true
        };
    }

    if (!wordInfo) return null;
    const index = await getIndex();
    if (!index) return null;

    if (dotRef && !dotCheckedWorkspace) {
        const wsIfaces = (index.interfacesByName && index.interfacesByName.get(dotRef.leftWord)) || [];
        const selectedIface = selectClosestDefinition(wsIfaces, document.uri);
        if (selectedIface) {
            const wsDotHit = buildInterfaceDotTarget(selectedIface, dotRef);
            if (wsDotHit) return wsDotHit;
        }
    }

    const {word, isMacro} = wordInfo;

    // 6. Transitive `include header symbols
    const {imports, transitive} = collectAllImports(document, structure, index, includeResolver);
    for (const inc of transitive) {
        const fileData = getFileDataForKey(inc.fileKey, inc.filePath, index);
        if (!fileData || !fileData.symbols) continue;
        const sym = fileData.symbols.find(s => {
            if (s.name !== word) return false;
            if (isMacro) return s.kind === 'define';
            return s.container === null || s.containerKind === null;
        });
        if (sym) {
            return {
                kind: sym.kind,
                name: sym.name,
                symbol: sym,
                uri: sym.uri,
                position: sym.namePosition,
                locations: [new vscode.Location(sym.uri, sym.namePosition)]
            };
        }
    }
    if (isMacro) return null;

    // 7. Imported package symbols (all kinds: typedef, enum_member, function, task, constant, parameter, localparam)
    const matchedImportedHits = [];
    for (const imp of imports) {
        if (imp.symbol !== '*' && imp.symbol !== word) continue;
        const pkgs = index.packagesByName?.get(imp.packageName) || [];
        for (const pkg of pkgs) {
            const sym = findPackageSymbol(pkg, word);
            if (sym) {
                matchedImportedHits.push({
                    ...sym,
                    uri: pkg.uri,
                    namePosition: sym.namePosition || pkg.namePosition
                });
            }
        }
    }
    if (matchedImportedHits.length) {
        const selected = selectClosestDefinition(matchedImportedHits, document.uri);
        return {
            kind: selected.kind || 'parameter',
            name: word,
            symbol: selected,
            uri: selected.uri,
            position: selected.namePosition,
            locations: [new vscode.Location(selected.uri, selected.namePosition)]
        };
    }

    // 8. Package / interface / fallback parameter / module names across workspace
    const packageHits = (index.packagesByName && index.packagesByName.get(word)) || [];
    if (packageHits.length) {
        const selected = selectClosestDefinition(packageHits, document.uri);
        return {
            kind: 'package',
            name: word,
            symbol: selected,
            uri: selected.uri,
            position: selected.namePosition,
            locations: definitionLocations(packageHits)
        };
    }

    const ifaceHits = (index.interfacesByName && index.interfacesByName.get(word)) || [];
    if (ifaceHits.length) {
        const selected = selectClosestDefinition(ifaceHits, document.uri);
        return {
            kind: 'interface',
            name: word,
            symbol: selected,
            uri: selected.uri,
            position: selected.namePosition,
            locations: definitionLocations(ifaceHits)
        };
    }

    const parameterHits = (index.parametersByName && index.parametersByName.get(word)) || [];
    if (parameterHits.length) {
        const selected = selectImportedParameter(parameterHits, structure, document.uri);
        if (selected) {
            return {
                kind: 'parameter',
                name: word,
                symbol: selected,
                uri: selected.uri,
                position: selected.namePosition,
                locations: [parameterLocation(selected)]
            };
        }
    }

    const definitions = index.byName?.get(word);
    if (definitions && definitions.length) {
        const selected = selectClosestDefinition(definitions, document.uri);
        return {
            kind: 'module',
            name: word,
            definition: selected,
            uri: selected.uri,
            position: selected.namePosition,
            locations: definitionLocations(definitions)
        };
    }
    return null;
}

async function provideWorkspaceDefinition(document, position, moduleIndex, findLocalDefinition, includeResolver) {
    const resolved = await resolveSymbolTarget(document, position, moduleIndex, findLocalDefinition, includeResolver);
    return resolved ? resolved.locations : null;
}

const DECLARATION_START_KEYWORD_RE = /^(?:parameter|localparam|input|output|inout|ref|wire|reg|logic|bit|byte|shortint|int|longint|integer|real|shortreal|realtime|string|const|genvar|typedef|function|task|modport|assign|always(?:_ff|_comb|_latch)?|initial|generate|endgenerate|module|endmodule|package|endpackage|interface|endinterface)\b(?!\s*')/;
const PREPROCESSOR_START_RE = /^`(?:define|include|ifdef|ifndef|else|elsif|endif|undef)\b/;

function getSourceReader(uri, fallbackDoc = null) {
    const doc = (fallbackDoc && typeof fallbackDoc.lineAt === 'function')
        ? fallbackDoc
        : getOpenRtlDocumentByKey(uriFileKey(uri));
    if (doc && typeof doc.lineAt === 'function') {
        let cachedFullText = null;
        return {
            totalLines: doc.lineCount,
            getLine: idx => doc.lineAt(idx).text,
            positionAt(offset) {
                if (typeof doc.positionAt === 'function') return doc.positionAt(offset);
                if (cachedFullText === null) {
                    cachedFullText = typeof doc.getText === 'function' ? doc.getText() : '';
                }
                return createPositionAt(cachedFullText)(offset);
            }
        };
    }
    const fsPath = getUriPath(uri);
    if (fsPath && fs.existsSync(fsPath)) {
        try {
            const text = fs.readFileSync(fsPath, 'utf8');
            const lines = text.split(/\r?\n/);
            const posAt = createPositionAt(text);
            return {
                totalLines: lines.length,
                getLine: idx => lines[idx] || '',
                positionAt: posAt
            };
        } catch {}
    }
    return null;
}

function scanLineTokens(rawLine, state = {inBlockComment: false}) {
    let inBlockComment = Boolean(state.inBlockComment);
    let inString = false;
    const maskedChars = rawLine.split('');
    let lineComment = '';
    let lineCommentCol = -1;

    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        const next = rawLine[i + 1];
        if (inBlockComment) {
            maskedChars[i] = ' ';
            if (ch === '*' && next === '/') {
                maskedChars[i + 1] = ' ';
                i++;
                inBlockComment = false;
            }
            continue;
        }
        if (inString) {
            maskedChars[i] = ' ';
            if (ch === '\\' && i + 1 < rawLine.length) {
                maskedChars[i + 1] = ' ';
                i++;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            lineCommentCol = i;
            lineComment = rawLine.slice(i + 2).trim();
            break;
        }
        if (ch === '/' && next === '*') {
            maskedChars[i] = ' ';
            maskedChars[i + 1] = ' ';
            i++;
            inBlockComment = true;
            continue;
        }
        if (ch === '"') {
            maskedChars[i] = ' ';
            inString = true;
        }
    }

    const codeEnd = lineCommentCol >= 0 ? lineCommentCol : rawLine.length;
    return {
        codePart: rawLine.slice(0, codeEnd),
        maskedCode: maskedChars.slice(0, codeEnd).join(''),
        lineComment,
        lineCommentCol,
        endInBlockComment: inBlockComment
    };
}

function normalizeBracketSpaces(segment) {
    let out = '';
    const stack = [];
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === '[') {
            stack.push({parenDepth: 0, braceDepth: 0, ternaryDepth: 0});
            out += '[';
            while (i + 1 < segment.length && (segment[i + 1] === ' ' || segment[i + 1] === '\t')) i++;
            continue;
        }
        if (ch === ']' && stack.length) {
            out = out.replace(/[ \t]+$/, '');
            stack.pop();
            out += ']';
            continue;
        }
        if (stack.length) {
            const top = stack[stack.length - 1];
            if (ch === '(') top.parenDepth++;
            else if (ch === ')') top.parenDepth = Math.max(0, top.parenDepth - 1);
            else if (ch === '{') top.braceDepth++;
            else if (ch === '}') top.braceDepth = Math.max(0, top.braceDepth - 1);
            else if (top.parenDepth === 0 && top.braceDepth === 0) {
                if (ch === '?') {
                    top.ternaryDepth++;
                } else if (ch === ':') {
                    const isScope = segment[i + 1] === ':' || segment[i - 1] === ':';
                    const isPartSelect = segment[i - 1] === '+' || segment[i - 1] === '-';
                    if (isScope) {
                        out += '::';
                        if (segment[i + 1] === ':') i++;
                        continue;
                    }
                    if (top.ternaryDepth > 0) {
                        top.ternaryDepth--;
                    } else if (!isPartSelect) {
                        out = out.replace(/[ \t]+$/, '');
                        out += ':';
                        while (i + 1 < segment.length && (segment[i + 1] === ' ' || segment[i + 1] === '\t')) i++;
                        continue;
                    }
                }
            }
        }
        out += ch;
    }
    return out;
}

function compactNonStringSegment(segment) {
    const collapsed = segment
        .replace(/[ \t]+/g, ' ')
        .replace(/ ([;,])/g, '$1');
    return normalizeBracketSpaces(collapsed);
}

function compactCodeLine(rawLine, preserveIndent = true) {
    const normalizedIndentMatch = /^([ \t]*)/.exec(rawLine || '');
    const indentRaw = normalizedIndentMatch ? normalizedIndentMatch[1] : '';
    const indent = preserveIndent ? indentRaw.replace(/\t/g, '    ') : '';
    const tokens = scanLineTokens(String(rawLine || ''), {inBlockComment: false});
    const body = tokens.codePart.slice(indentRaw.length).trimEnd();
    const trailingComment = tokens.lineCommentCol >= 0 && tokens.lineComment ? ` // ${tokens.lineComment}` : '';
    if (!body && !trailingComment) return '';

    let out = '';
    let i = 0;
    let segStart = 0;
    let inString = false;
    while (i < body.length) {
        const ch = body[i];
        if (!inString && ch === '"') {
            if (i > segStart) out += compactNonStringSegment(body.slice(segStart, i));
            inString = true;
            const strStart = i;
            i++;
            while (i < body.length) {
                if (body[i] === '\\' && i + 1 < body.length) {
                    i += 2;
                } else if (body[i] === '"') {
                    i++;
                    inString = false;
                    break;
                } else {
                    i++;
                }
            }
            out += body.slice(strStart, i);
            segStart = i;
            continue;
        }
        i++;
    }
    if (segStart < body.length) {
        out += compactNonStringSegment(body.slice(segStart));
    }
    return indent + out.trim() + trailingComment;
}

function findItemStartColOnLine(maskedLine, targetCol) {
    const limit = Math.max(0, Math.min(maskedLine.length, targetCol | 0));
    const frames = [{closeChar: null, boundary: 0, commaAtZero: false}];
    for (let i = 0; i < limit; i++) {
        const ch = maskedLine[i];
        if (ch === '(' || ch === '{' || ch === '[') {
            const closeChar = ch === '(' ? ')' : (ch === '{' ? '}' : ']');
            frames.push({closeChar, boundary: i + 1, commaAtZero: false});
        } else if (ch === ')' || ch === '}' || ch === ']') {
            if (frames.length > 1 && frames[frames.length - 1].closeChar === ch) {
                frames.pop();
            } else {
                frames[frames.length - 1].boundary = i + 1;
                frames[frames.length - 1].commaAtZero = false;
            }
        } else if (ch === ';') {
            frames[frames.length - 1].boundary = i + 1;
            frames[frames.length - 1].commaAtZero = false;
        } else if (ch === ',') {
            frames[frames.length - 1].boundary = i + 1;
            frames[frames.length - 1].commaAtZero = frames.length === 1;
        }
    }
    const top = frames[frames.length - 1];
    if (top.commaAtZero) {
        const afterComma = maskedLine.slice(top.boundary, limit).trimStart();
        if (!DECLARATION_START_KEYWORD_RE.test(afterComma)) {
            return 0;
        }
    }
    return top.boundary;
}

function stripTrailingDeclarationPunctuation(line) {
    const tokens = scanLineTokens(line, {inBlockComment: false});
    const trimmedMasked = tokens.maskedCode.trimEnd();
    if (!trimmedMasked) return line.trimEnd();
    const lastChar = trimmedMasked[trimmedMasked.length - 1];
    if (lastChar !== ',' && lastChar !== ';') return line.trimEnd();
    const cutIdx = trimmedMasked.length - 1;
    return (tokens.codePart.slice(0, cutIdx) + tokens.codePart.slice(cutIdx + 1)).trimEnd();
}

function dedentAndClampLines(rawLines, options = {}) {
    const expanded = rawLines.map(line => {
        const m = /^([ \t]*)(.*)$/.exec(line || '');
        return (m ? m[1].replace(/\t/g, '    ') : '') + (m ? m[2] : '');
    });
    const nonEmpty = expanded.filter(l => l.trim().length > 0);
    if (!nonEmpty.length) return [];

    let minIndent = Infinity;
    for (let idx = 0; idx < expanded.length; idx++) {
        if (!expanded[idx].trim()) continue;
        if (options.slicedStart && idx === 0) continue;
        const indentLen = /^ */.exec(expanded[idx])[0].length;
        if (indentLen < minIndent) minIndent = indentLen;
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;

    if (options.slicedStart && options.baseLineIndentLen > 0 && minIndent >= options.baseLineIndentLen) {
        minIndent = Math.max(minIndent, options.baseLineIndentLen);
    }

    const dedented = expanded.map((line, idx) => {
        if (!line.trim()) return '';
        let stripped;
        if (options.slicedStart && idx === 0) {
            stripped = line.trimStart();
        } else {
            stripped = line.slice(Math.min(minIndent, /^ */.exec(line)[0].length));
        }
        const indentMatch = /^( *)(.*)$/.exec(stripped);
        const relIndent = indentMatch[1].length;
        const clampedIndent = idx > 0 && relIndent > 12 ? '        ' : indentMatch[1];
        return compactCodeLine(clampedIndent + indentMatch[2], true);
    }).filter((line, idx, arr) => {
        if (line !== '') return true;
        return idx > 0 && idx < arr.length - 1;
    });

    if (dedented.length && !options.keepTrailingPunctuation) {
        dedented[dedented.length - 1] = stripTrailingDeclarationPunctuation(dedented[dedented.length - 1]);
    }
    return dedented.filter((l, idx) => idx < dedented.length - 1 || l.trim().length > 0);
}

function isDecorativeComment(comment) {
    const text = String(comment || '').trim();
    if (!text) return true;
    return /^[-=*_~/#\s]+$/.test(text);
}

function combineHoverComments(comments) {
    const unique = [];
    for (const raw of comments) {
        const clean = String(raw || '').trim();
        if (!clean || isDecorativeComment(clean)) continue;
        if (!unique.includes(clean)) unique.push(clean);
    }
    return unique.join(' · ');
}

function truncateDisplayLines(lines, kind, hasUnclosedBrace, hasUnclosedParen) {
    if (kind === 'define') {
        if (lines.length <= 4) return lines;
        return [...lines.slice(0, 3), '  ...'];
    }
    if (kind === 'function' || kind === 'task') {
        if (lines.length <= 6) return lines;
        if (hasUnclosedParen) return [...lines.slice(0, 4), '  ...', ')'];
        return [...lines.slice(0, 5), '  ...'];
    }
    if (kind === 'typedef') {
        if (lines.length <= 6) return lines;
        const last = lines[lines.length - 1];
        if (/^\s*\}/.test(last)) {
            return [...lines.slice(0, 4), '  ...', last];
        }
        return [...lines.slice(0, 5), '  ...'];
    }
    if (kind === 'modport') {
        if (lines.length <= 6) return lines;
        if (hasUnclosedParen) return [...lines.slice(0, 4), '  ...', ')'];
        return [...lines.slice(0, 5), '  ...'];
    }
    if (lines.length <= 4) return lines;
    if (hasUnclosedBrace) return [...lines.slice(0, 3), '  ...', '}'];
    if (hasUnclosedParen) return [...lines.slice(0, 3), '  ...', ')'];
    return [...lines.slice(0, 3), '  ...'];
}

function readCompactDeclaration(uri, startLine, options = {}) {
    const reader = options.reader || getSourceReader(uri, options.fallbackDoc);
    if (!reader || startLine < 0 || startLine >= reader.totalLines) {
        return {code: options.fallbackSignature ? compactCodeLine(options.fallbackSignature, false) : '', description: ''};
    }

    const kind = options.kind || 'local';
    const isRoutine = kind === 'function' || kind === 'task';
    const isTypedef = kind === 'typedef';
    const isDefine = kind === 'define';
    const isModport = kind === 'modport';
    const isBlockDecl = isRoutine || isTypedef;
    const maxScanLines = isDefine ? 32 : (isBlockDecl || isModport ? 48 : 64);

    const firstRaw = reader.getLine(startLine);
    const firstTokens = scanLineTokens(firstRaw, {inBlockComment: false});
    const baseLineIndentLen = (/^[ \t]*/.exec(firstRaw)[0] || '').replace(/\t/g, '    ').length;

    let startCol = 0;
    let prependModport = false;
    if (options.offsetCol != null && options.offsetCol > 0 && options.offsetCol < firstRaw.length) {
        if (isModport) {
            const before = firstTokens.maskedCode.slice(0, options.offsetCol);
            const kwMatch = /\bmodport\s+$/.exec(before);
            if (kwMatch) {
                startCol = options.offsetCol - kwMatch[0].length;
            } else {
                startCol = options.offsetCol;
                prependModport = true;
            }
        } else {
            startCol = options.offsetCol;
        }
    } else if (options.targetCol != null && options.targetCol > 0) {
        startCol = findItemStartColOnLine(firstTokens.maskedCode, options.targetCol);
    }

    const slicedStart = startCol > 0;
    const collected = [];
    let state = {inBlockComment: false};
    let parenDepth = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let headerComment = '';
    let closingComment = '';

    for (let i = startLine; i < reader.totalLines && collected.length < maxScanLines; i++) {
        const rawLine = reader.getLine(i);
        const tokens = scanLineTokens(rawLine, state);
        state = {inBlockComment: tokens.endInBlockComment};

        const lineOffset = i === startLine ? Math.min(startCol, rawLine.length) : 0;
        const codeSlice = tokens.codePart.slice(lineOffset);
        const maskedSlice = tokens.maskedCode.slice(lineOffset);

        if (i > startLine && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
            const trimmedMasked = maskedSlice.trimStart();
            if (!isBlockDecl && !isDefine) {
                if (/^[)}\],;]/.test(trimmedMasked) || DECLARATION_START_KEYWORD_RE.test(trimmedMasked) || PREPROCESSOR_START_RE.test(trimmedMasked)) {
                    break;
                }
            } else if (isModport && /^[)}\];]/.test(trimmedMasked)) {
                break;
            }
        }

        if (isDefine) {
            const hasContinuation = /\\\s*$/.test(maskedSlice);
            let cleanLine = codeSlice.replace(/\s+$/, '');
            if (i === startLine && !tokens.endInBlockComment && tokens.lineComment) {
                headerComment = tokens.lineComment;
            }
            if (!hasContinuation && tokens.lineComment) {
                closingComment = tokens.lineComment;
            }
            collected.push({
                code: cleanLine,
                keepInlineComment: false
            });
            if (!hasContinuation) break;
            continue;
        }

        let stopAt = -1;
        let endedByStop = false;
        for (let c = 0; c < maskedSlice.length; c++) {
            const ch = maskedSlice[c];
            if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
                if (ch === ';') {
                    stopAt = c;
                    endedByStop = true;
                    break;
                }
                if (!isBlockDecl && ch === ',') {
                    stopAt = c;
                    endedByStop = true;
                    break;
                }
                if (!isBlockDecl && (ch === ')' || ch === '}' || ch === ']')) {
                    stopAt = c;
                    endedByStop = true;
                    break;
                }
            }
            if (ch === '(') parenDepth++;
            else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
            else if (ch === '{') braceDepth++;
            else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
            else if (ch === '[') bracketDepth++;
            else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        }

        const lineCode = (stopAt >= 0 ? codeSlice.slice(0, stopAt) : codeSlice).replace(/\s+$/, '');
        const afterStopMasked = stopAt >= 0 ? maskedSlice.slice(stopAt) : '';
        const commentBelongsToItem = Boolean(tokens.lineComment)
            && (stopAt < 0 || /^[\s,;)\]}]*$/.test(afterStopMasked));

        const keepInnerComment = isBlockDecl && !endedByStop && (i > startLine || (parenDepth > 0 && /,\s*$/.test(lineCode))) && tokens.lineComment;
        const isHeaderOuterComment = i === startLine && commentBelongsToItem && !keepInnerComment;
        if (isHeaderOuterComment) {
            headerComment = tokens.lineComment;
        }
        if (endedByStop && commentBelongsToItem) {
            closingComment = tokens.lineComment;
        }

        const displayRaw = keepInnerComment ? `${lineCode} // ${tokens.lineComment}` : lineCode;
        collected.push({
            code: i === startLine && prependModport ? `modport ${displayRaw.trimStart()}` : displayRaw,
            lineComment: !keepInnerComment && commentBelongsToItem ? tokens.lineComment : ''
        });

        if (endedByStop) break;
    }

    // Capture trailing comment when a multiline declaration closes without a comma before `)` / `}` on the next line.
    if (!closingComment && collected.length > 1) {
        const lastItem = collected[collected.length - 1];
        if (lastItem && lastItem.lineComment) closingComment = lastItem.lineComment;
    }

    const dedented = dedentAndClampLines(
        collected.map(item => item.code),
        {
            slicedStart,
            baseLineIndentLen,
            keepTrailingPunctuation: isDefine
        }
    );

    if (!dedented.length) {
        return {
            code: options.fallbackSignature ? compactCodeLine(options.fallbackSignature, false) : '',
            description: combineHoverComments([headerComment, closingComment])
        };
    }

    let dispParen = 0;
    let dispBrace = 0;
    const displayMax = isBlockDecl || isModport ? 6 : 4;
    const previewLimit = isBlockDecl || isModport ? 4 : 3;
    for (let idx = 0; idx < Math.min(dedented.length, previewLimit); idx++) {
        const masked = scanLineTokens(dedented[idx]).maskedCode;
        for (const ch of masked) {
            if (ch === '(') dispParen++;
            else if (ch === ')') dispParen = Math.max(0, dispParen - 1);
            else if (ch === '{') dispBrace++;
            else if (ch === '}') dispBrace = Math.max(0, dispBrace - 1);
        }
    }

    const truncated = dedented.length > displayMax
        ? truncateDisplayLines(dedented, kind, dispBrace > 0, dispParen > 0)
        : dedented;

    return {
        code: truncated.join('\n').trim(),
        description: combineHoverComments([headerComment, closingComment])
    };
}

function readCompactItemPreview(uri, line, nameCol, kind, fallbackSignature, reader) {
    const res = readCompactDeclaration(uri, Math.max(0, line), {
        kind,
        targetCol: nameCol,
        fallbackSignature,
        reader
    });
    if (!res.code) return fallbackSignature ? compactCodeLine(fallbackSignature, false) : '';
    const firstLine = res.code.split('\n')[0].trim();
    return res.code.includes('\n') ? `${firstLine} ...` : firstLine;
}

function pluralizeCount(count, singular, plural = `${singular}s`) {
    return `${count} ${count === 1 ? singular : plural}`;
}

function collectMemberPreviews(items, uri, reader, isPort) {
    return (items || []).map(item => {
        const pos = isPort ? item.position : item.namePosition;
        const line = pos ? pos.line : (item.line || 0);
        const col = pos ? pos.character : (item.col || 0);
        const kind = isPort ? (item.direction || 'port') : (item.kind || 'parameter');
        const fallback = isPort ? `${item.direction || 'port'} ${item.name}` : (item.signature || `parameter ${item.name}`);
        return readCompactItemPreview(uri, line, col, kind, fallback, reader);
    }).filter(Boolean);
}

function formatModuleHoverSummary(def, fallbackUri, sourceReader = null) {
    if (!def) return {code: '', description: ''};
    const uri = def.uri || fallbackUri;
    const reader = sourceReader || getSourceReader(uri);
    const modLine = def.namePosition ? def.namePosition.line : (def.line || 0);
    const headerComment = reader && modLine >= 0 && modLine < reader.totalLines
        ? scanLineTokens(reader.getLine(modLine)).lineComment
        : '';

    const ports = def.ports || [];
    const firstPortLine = ports.length && ports[0].position ? ports[0].position.line : Infinity;
    const headerParams = (def.parameters || []).filter(p => p.kind === 'parameter' || p.line < firstPortLine);
    const paramCount = headerParams.length;
    const portCount = ports.length;

    const statParts = [];
    if (paramCount > 0) statParts.push(pluralizeCount(paramCount, 'param'));
    if (portCount > 0) statParts.push(pluralizeCount(portCount, 'port'));
    const statsLine = statParts.join(' · ');
    const description = combineHoverComments([statsLine, headerComment]);

    if (paramCount === 0 && portCount === 0) {
        return {code: `module ${def.name};`, description};
    }

    if (paramCount === 0 && portCount <= 4) {
        const portLines = collectMemberPreviews(ports, uri, reader, true);
        if (portLines.length) {
            const body = portLines.map((l, idx) => `    ${l}${idx < portLines.length - 1 ? ',' : ''}`);
            return {code: [`module ${def.name} (`, ...body, ');'].join('\n'), description};
        }
    }

    if (portCount === 0 && paramCount <= 4) {
        const paramLines = collectMemberPreviews(headerParams, uri, reader, false);
        if (paramLines.length) {
            const body = paramLines.map((l, idx) => `    ${l}${idx < paramLines.length - 1 ? ',' : ''}`);
            return {code: [`module ${def.name} #(`, ...body, ');'].join('\n'), description};
        }
    }

    let maxParams = 0;
    let maxPorts = 0;
    if (paramCount > 0 && portCount > 0) {
        maxParams = Math.min(paramCount, portCount === 1 ? 3 : 2);
        maxPorts = Math.min(portCount, 4 - maxParams);
        if (maxParams + maxPorts < 4 && paramCount > maxParams) {
            maxParams = Math.min(paramCount, 4 - maxPorts);
        }
    } else if (paramCount > 0) {
        maxParams = Math.min(paramCount, 4);
    } else {
        maxPorts = Math.min(portCount, 4);
    }

    const totalItems = paramCount + portCount;
    const isTruncated = totalItems > maxParams + maxPorts;
    const lines = [
        `module ${def.name}`,
        ...collectMemberPreviews(headerParams.slice(0, maxParams), uri, reader, false).map(l => `    ${l}`),
        ...collectMemberPreviews(ports.slice(0, maxPorts), uri, reader, true).map(l => `    ${l}`)
    ];
    if (isTruncated && lines.length < 6) {
        lines.push('    ...');
    }
    return {code: lines.slice(0, 6).join('\n'), description};
}

function formatPackageHoverSummary(pkg, fallbackUri, sourceReader = null) {
    if (!pkg) return {code: '', description: ''};
    const uri = pkg.uri || fallbackUri;
    const reader = sourceReader || getSourceReader(uri);
    const pkgLine = pkg.namePosition ? pkg.namePosition.line : (pkg.line || 0);
    const headerComment = reader && pkgLine >= 0 && pkgLine < reader.totalLines
        ? scanLineTokens(reader.getLine(pkgLine)).lineComment
        : '';

    const parts = [];
    const paramCount = (pkg.parameters || []).length;
    const typedefCount = (pkg.typedefs || []).length;
    const fnCount = (pkg.functions || []).length;
    const taskCount = (pkg.tasks || []).length;
    const constCount = (pkg.constants || []).length;
    if (paramCount > 0) parts.push(pluralizeCount(paramCount, 'param'));
    if (typedefCount > 0) parts.push(pluralizeCount(typedefCount, 'typedef'));
    if (fnCount > 0) parts.push(pluralizeCount(fnCount, 'function'));
    if (taskCount > 0) parts.push(pluralizeCount(taskCount, 'task'));
    if (constCount > 0) parts.push(pluralizeCount(constCount, 'const'));
    const statsLine = parts.length ? parts.join(' · ') : '0 members';

    return {
        code: `package ${pkg.name};`,
        description: combineHoverComments([statsLine, headerComment])
    };
}

function formatInterfaceHoverSummary(iface, fallbackUri, sourceReader = null) {
    if (!iface) return {code: '', description: ''};
    const uri = iface.uri || fallbackUri;
    const reader = sourceReader || getSourceReader(uri);
    const ifaceLine = iface.namePosition ? iface.namePosition.line : (iface.line || 0);
    const headerComment = reader && ifaceLine >= 0 && ifaceLine < reader.totalLines
        ? scanLineTokens(reader.getLine(ifaceLine)).lineComment
        : '';

    const ports = iface.ports || [];
    const params = iface.parameters || [];
    const modports = iface.modports || [];

    let code = `interface ${iface.name};`;
    if (params.length === 0 && ports.length > 0 && ports.length <= 3) {
        const portLines = collectMemberPreviews(ports, uri, reader, true);
        if (portLines.length === 1) {
            code = `interface ${iface.name} (${portLines[0]});`;
        } else if (portLines.length > 1) {
            const body = portLines.map((l, idx) => `    ${l}${idx < portLines.length - 1 ? ',' : ''}`);
            code = [`interface ${iface.name} (`, ...body, ');'].join('\n');
        }
    } else if (params.length > 0 || ports.length > 3) {
        const previewParams = params.slice(0, 2);
        const previewPorts = ports.slice(0, 3 - previewParams.length);
        const lines = [
            `interface ${iface.name}`,
            ...collectMemberPreviews(previewParams, uri, reader, false).map(l => `    ${l}`),
            ...collectMemberPreviews(previewPorts, uri, reader, true).map(l => `    ${l}`)
        ];
        if (params.length + ports.length > previewParams.length + previewPorts.length && lines.length < 6) {
            lines.push('    ...');
        }
        code = lines.slice(0, 6).join('\n');
    }

    const descParts = [];
    if (params.length > 0) descParts.push(pluralizeCount(params.length, 'param'));
    if (ports.length > 0) descParts.push(pluralizeCount(ports.length, 'port'));
    if (modports.length > 0) {
        const shown = modports.slice(0, 5).map(mp => `\`${mp.name}\``).join(', ');
        const extra = modports.length > 5 ? ` (+${modports.length - 5} more)` : '';
        descParts.push(`modports: ${shown}${extra}`);
    }
    if (headerComment) descParts.push(headerComment);

    return {
        code,
        description: descParts.join(' · ')
    };
}

function renderHoverMarkdown({kindLabel, lineNum, relPath, isLocalLocation, lang, code, description}) {
    const md = new vscode.MarkdownString();
    if (kindLabel) {
        if (isLocalLocation) {
            md.appendMarkdown(`*${kindLabel}* · Line ${lineNum}  \n`);
        } else {
            md.appendMarkdown(`*${kindLabel}* · \`${relPath}:${lineNum}\`  \n`);
        }
    } else {
        md.appendMarkdown(`*Line ${lineNum}*  \n`);
    }
    if (code) {
        md.appendCodeblock(code, lang);
    }
    if (description) {
        md.appendMarkdown(`\n${description}\n`);
    }
    return md;
}

function resolveContainerHoverSummary({kind, name, line, targetUri, targetPath, reader, structure, document, definition, symbol, allowStructureLookup}) {
    const toPos = off => reader.positionAt(off);
    if (kind === 'module') {
        let modDef = definition;
        if (!modDef && allowStructureLookup && reader) {
            const modInfo = (structure.modules || []).find(m => m.name === name && m.line === (line ?? m.line));
            if (modInfo) modDef = asDefinition(targetUri, document.getText(), modInfo, toPos);
        }
        return modDef ? formatModuleHoverSummary(modDef, targetUri, reader) : null;
    }
    if (kind === 'interface') {
        let ifaceDef = definition || symbol;
        if ((!ifaceDef || !ifaceDef.modports) && allowStructureLookup && reader) {
            const ifaceInfo = (structure.interfaces || []).find(i => i.name === name && i.line === (line ?? i.line));
            if (ifaceInfo) ifaceDef = enrichInterface(targetUri, targetPath, uriFileKey(targetUri), ifaceInfo, toPos);
        }
        return ifaceDef ? formatInterfaceHoverSummary(ifaceDef, targetUri, reader) : null;
    }
    if (kind === 'package') {
        let pkgDef = symbol;
        if ((!pkgDef || !pkgDef.parameters) && allowStructureLookup && reader) {
            const pkgInfo = (structure.packages || []).find(p => p.name === name && p.line === (line ?? p.line));
            if (pkgInfo) pkgDef = enrichPackage(targetUri, targetPath, uriFileKey(targetUri), pkgInfo, toPos);
        }
        return pkgDef ? formatPackageHoverSummary(pkgDef, targetUri, reader) : null;
    }
    return null;
}

function buildLocalFallbackHover(document, position, location, wordRange) {
    if (!document || !location) return null;
    const wr = wordRange || document.getWordRangeAtPosition(position, /[\w`$]+/);
    if (!wr) return null;
    const rawWord = document.getText(wr);
    const word = rawWord.startsWith('`') ? rawWord.slice(1) : rawWord;
    const structure = getParsedDocument(document);
    const reader = getSourceReader(document.uri, document);
    const declPos = location.range.start;
    const lineNum = declPos.line + 1;
    const targetPath = getUriPath(document.uri);
    const lang = codeFenceLangForPath(targetPath, document.languageId);

    const matchedSym = (structure.symbols || []).find(s => s.name === word && s.line === declPos.line) || null;
    const resolvedLocal = resolveLocalDeclarationKind(document, structure, word, declPos, matchedSym);
    const kind = resolvedLocal.kind;
    const kindLabel = kind ? (SYMBOL_KIND_LABELS[kind] || kind) : null;

    let formatted = resolveContainerHoverSummary({
        kind,
        name: word,
        line: declPos.line,
        targetUri: document.uri,
        targetPath,
        reader,
        structure,
        document,
        definition: null,
        symbol: resolvedLocal.symbol,
        allowStructureLookup: true
    });

    if (!formatted) {
        let startLine = declPos.line;
        let offsetCol = null;
        if (resolvedLocal.symbol && resolvedLocal.symbol.offset != null) {
            const offsetPos = reader.positionAt(resolvedLocal.symbol.offset);
            startLine = offsetPos.line;
            offsetCol = offsetPos.character;
        }
        formatted = readCompactDeclaration(document.uri, startLine, {
            kind: kind || 'local',
            targetCol: declPos.line === startLine ? declPos.character : 0,
            offsetCol,
            fallbackSignature: resolvedLocal.symbol?.signature,
            reader
        });
    }

    const md = renderHoverMarkdown({
        kindLabel,
        lineNum,
        relPath: '',
        isLocalLocation: true,
        lang,
        code: formatted.code,
        description: formatted.description
    });
    return new vscode.Hover(md, wr);
}

async function provideWorkspaceHover(document, position, moduleIndex, findLocalDefinition, includeResolver) {
    const wordRange = document.getWordRangeAtPosition(position, /[\w`$]+/);
    const structure = getParsedDocument(document);
    const includeItem = findIncludeAtPosition(structure, position);
    if (!wordRange && !includeItem) return null;

    const resolved = await resolveSymbolTarget(document, position, moduleIndex, findLocalDefinition, includeResolver, {
        structure,
        allowStale: true
    });
    if (!resolved) return null;

    if (resolved.kind === 'include') {
        const md = new vscode.MarkdownString();
        const hit = resolved.includeHit;
        const rel = formatRelativeSourcePath(hit.uri, document.uri);
        md.appendMarkdown(`**Include 文件**：\`${hit.target || path.basename(hit.filePath)}\`  \n`);
        md.appendMarkdown(`路径：\`${rel}\`  \n`);
        md.appendMarkdown(`解析来源：${formatIncludeSourceLabel(hit)}`);
        return new vscode.Hover(md, resolved.range || wordRange);
    }

    const targetUri = resolved.uri || document.uri;
    const targetPath = getUriPath(targetUri);
    const lang = codeFenceLangForPath(targetPath, document.languageId);
    const lineNum = (resolved.position ? resolved.position.line : 0) + 1;
    const relPath = formatRelativeSourcePath(targetUri, document.uri);
    const kindLabel = SYMBOL_KIND_LABELS[resolved.kind] || resolved.kind || 'symbol';
    const isLocalLocation = Boolean(resolved.isLocal && (!targetPath || uriFileKey(targetUri) === uriFileKey(document.uri)));

    const reader = getSourceReader(targetUri, isLocalLocation ? document : null);
    let formatted = resolveContainerHoverSummary({
        kind: resolved.kind,
        name: resolved.name,
        line: resolved.position?.line,
        targetUri,
        targetPath,
        reader,
        structure,
        document,
        definition: resolved.definition,
        symbol: resolved.symbol,
        allowStructureLookup: isLocalLocation
    });

    if (!formatted) {
        let startLine = resolved.position ? resolved.position.line : 0;
        let offsetCol = null;
        if (resolved.symbol && resolved.symbol.offset != null && resolved.kind !== 'local' && reader) {
            const offsetPos = reader.positionAt(resolved.symbol.offset);
            startLine = offsetPos.line;
            offsetCol = offsetPos.character;
        }
        const targetCol = resolved.position && resolved.position.line === startLine
            ? resolved.position.character
            : (offsetCol ?? 0);
        formatted = readCompactDeclaration(targetUri, startLine, {
            kind: resolved.kind,
            targetCol,
            offsetCol,
            fallbackSignature: resolved.symbol?.signature,
            reader
        });
    }

    const md = renderHoverMarkdown({
        kindLabel,
        lineNum,
        relPath,
        isLocalLocation,
        lang,
        code: formatted.code,
        description: formatted.description
    });
    return new vscode.Hover(md, wordRange);
}

function symbolCompletionKind(kind) {
    const K = vscode.CompletionItemKind || {};
    if (kind === 'function') return K.Function ?? K.Method ?? 2;
    if (kind === 'task') return K.Method ?? K.Function ?? 1;
    if (kind === 'parameter' || kind === 'localparam' || kind === 'constant' || kind === 'define') {
        return K.Constant ?? K.Value ?? 20;
    }
    if (kind === 'enum_member') return K.EnumMember ?? K.Constant ?? 19;
    if (kind === 'typedef') return K.Struct ?? K.TypeParameter ?? 21;
    if (kind === 'interface' || kind === 'modport') return K.Interface ?? K.Class ?? 7;
    if (kind === 'module' || kind === 'package') return K.Module ?? K.Class ?? 8;
    return K.Variable ?? 5;
}

async function collectWorkspaceCompletionItems(document, position, moduleIndex, includeResolver) {
    const items = [];
    const seen = new Set();
    const pushItem = (label, kind, detail, sortPrefix = '2_', insertText = null) => {
        if (!label || seen.has(`${sortPrefix}:${label}`)) return;
        seen.add(`${sortPrefix}:${label}`);
        const ci = new vscode.CompletionItem(label, kind);
        ci.detail = detail;
        ci.sortText = `${sortPrefix}${label}`;
        if (insertText) ci.insertText = insertText;
        items.push(ci);
    };

    const text = document.getText();
    const structure = getParsedDocument(document, text);
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
    const pkgPrefixMatch = /([A-Za-z_][A-Za-z0-9_$]*)\s*::\s*[A-Za-z0-9_$]*$/.exec(linePrefix);
    const macroPrefixMatch = /`[A-Za-z0-9_$]*$/.exec(linePrefix);

    const index = moduleIndex ? await moduleIndex.get({allowStale: true}) : null;

    // Context: pkg::<cursor>
    if (pkgPrefixMatch && index) {
        const pkgName = pkgPrefixMatch[1];
        const pkgs = index.packagesByName?.get(pkgName) || [];
        const selected = selectClosestDefinition(pkgs, document.uri);
        if (selected) {
            for (const sym of selected.symbols || []) {
                const lineNum = (sym.namePosition ? sym.namePosition.line : (sym.line || 0)) + 1;
                pushItem(sym.name, symbolCompletionKind(sym.kind), `[Otter] ${pkgName}::${sym.name} (${sym.kind}, line ${lineNum})`, '0_');
            }
        }
        return items;
    }

    // Current document symbols from parseRtlDocument
    for (const sym of structure.symbols || []) {
        if (macroPrefixMatch && sym.kind !== 'define') continue;
        const lineNum = (sym.line || 0) + 1;
        pushItem(sym.name, symbolCompletionKind(sym.kind), `[Otter] ${sym.kind} (line ${lineNum})`, '2_');
    }

    // Current document local signals/ports via parseDeclBody
    if (!macroPrefixMatch) {
        for (let i = 0; i < document.lineCount; i++) {
            const line = document.lineAt(i).text.replace(/\/\/.*$/, '').trim();
            if (!line) continue;
            const dd = parseDeclBody(line);
            if (!dd) continue;
            for (const dn of declNames(dd)) {
                if (!dn) continue;
                pushItem(dn, symbolCompletionKind('variable'), `[Otter] ${dd.type} (line ${i + 1})`, '2_');
            }
        }
    }

    if (!index) return items;

    // Transitively included header symbols
    const {imports, transitive} = collectAllImports(document, structure, index, includeResolver);
    for (const inc of transitive) {
        const fileData = getFileDataForKey(inc.fileKey, inc.filePath, index);
        if (!fileData || !fileData.symbols) continue;
        const rel = formatRelativeSourcePath(inc.uri, document.uri);
        for (const sym of fileData.symbols) {
            if (macroPrefixMatch && sym.kind !== 'define') continue;
            if (sym.container !== null && sym.containerKind !== null) continue;
            const lineNum = (sym.namePosition ? sym.namePosition.line : (sym.line || 0)) + 1;
            pushItem(
                sym.name,
                symbolCompletionKind(sym.kind),
                `[Otter] ${rel}:${lineNum} · ${sym.signature || sym.kind}`,
                '3_'
            );
        }
    }

    if (macroPrefixMatch) return items;

    // Imported package symbols
    for (const imp of imports) {
        const pkgs = index.packagesByName?.get(imp.packageName) || [];
        const selected = selectClosestDefinition(pkgs, document.uri);
        if (!selected) continue;
        const rel = formatRelativeSourcePath(selected.uri, document.uri);
        for (const sym of selected.symbols || []) {
            if (imp.symbol !== '*' && imp.symbol !== sym.name) continue;
            const lineNum = (sym.namePosition ? sym.namePosition.line : (sym.line || 0)) + 1;
            pushItem(
                sym.name,
                symbolCompletionKind(sym.kind),
                `[Otter] ${selected.name} (${rel}:${lineNum}) · ${sym.signature || sym.kind}`,
                '3_'
            );
        }
    }

    // Workspace modules, interfaces, packages
    for (const [name, defs] of index.byName || []) {
        const selected = selectClosestDefinition(defs, document.uri);
        const rel = selected ? formatRelativeSourcePath(selected.uri, document.uri) : '';
        pushItem(name, symbolCompletionKind('module'), `[Otter] module ${rel ? `(${rel})` : ''}`, '4_');
    }
    for (const [name, ifaces] of index.interfacesByName || []) {
        const selected = selectClosestDefinition(ifaces, document.uri);
        const rel = selected ? formatRelativeSourcePath(selected.uri, document.uri) : '';
        pushItem(name, symbolCompletionKind('interface'), `[Otter] interface ${rel ? `(${rel})` : ''}`, '4_');
    }
    for (const [name, pkgs] of index.packagesByName || []) {
        const selected = selectClosestDefinition(pkgs, document.uri);
        const rel = selected ? formatRelativeSourcePath(selected.uri, document.uri) : '';
        pushItem(name, symbolCompletionKind('package'), `[Otter] package ${rel ? `(${rel})` : ''}`, '4_');
    }

    return items;
}

class RtlDocumentLinkProvider {
    constructor(moduleIndex, includeResolver) {
        this.moduleIndex = moduleIndex;
        this.includeResolver = includeResolver;
    }

    async provideDocumentLinks(document, token) {
        const structure = getParsedDocument(document);
        if (!structure.includes.length) return [];
        const index = await this.moduleIndex.get();
        if (token && token.isCancellationRequested) return [];
        const links = [];
        const LinkCtor = vscode.DocumentLink;
        for (const inc of structure.includes) {
            const hit = resolveIncludeEntry(inc, document.uri, index, this.includeResolver);
            if (!hit) continue;
            const range = new vscode.Range(
                new vscode.Position(inc.line, inc.pathStartCol),
                new vscode.Position(inc.line, inc.pathEndCol)
            );
            const rel = formatRelativeSourcePath(hit.uri, document.uri);
            const tooltip = `打开 ${rel}（解析来源：${formatIncludeSourceLabel(hit)}）`;
            if (typeof LinkCtor === 'function') {
                const link = new LinkCtor(range, hit.uri);
                link.tooltip = tooltip;
                links.push(link);
            } else {
                links.push({range, target: hit.uri, tooltip});
            }
        }
        return links;
    }
}

function symbolKindToVscode(kind, typeKind) {
    const SK = vscode.SymbolKind || {};
    if (kind === 'module') return SK.Module ?? SK.Class ?? 1;
    if (kind === 'package') return SK.Package ?? SK.Namespace ?? SK.Module ?? 3;
    if (kind === 'interface') return SK.Interface ?? 10;
    if (kind === 'modport') return SK.Property ?? 6;
    if (kind === 'function') return SK.Function ?? 11;
    if (kind === 'task') return SK.Method ?? 5;
    if (kind === 'parameter' || kind === 'localparam' || kind === 'constant' || kind === 'define') {
        return SK.Constant ?? 13;
    }
    if (kind === 'enum_member') return SK.EnumMember ?? SK.Constant ?? 21;
    if (kind === 'typedef') {
        return typeKind === 'enum' ? (SK.Enum ?? 9) : (SK.Struct ?? SK.TypeParameter ?? 22);
    }
    if (kind === 'instance') return SK.Object ?? SK.Field ?? 18;
    return SK.Variable ?? 12;
}

function clampRange(range, selectionRange) {
    const startBefore = selectionRange.start.line > range.start.line
        || (selectionRange.start.line === range.start.line && selectionRange.start.character >= range.start.character);
    const endAfter = selectionRange.end.line < range.end.line
        || (selectionRange.end.line === range.end.line && selectionRange.end.character <= range.end.character);
    if (startBefore && endAfter) return range;
    const minStart = startBefore ? range.start : selectionRange.start;
    const maxEnd = endAfter ? range.end : selectionRange.end;
    return new vscode.Range(minStart, maxEnd);
}

function makeDocumentSymbol(document, name, detail, kind, typeKind, startOffset, endOffset, nameOffset) {
    const safeNameOffset = Math.max(0, nameOffset ?? startOffset ?? 0);
    const safeStart = Math.max(0, Math.min(startOffset ?? safeNameOffset, safeNameOffset));
    const nameLen = Math.max(1, (name || '').length);
    const safeEnd = Math.max(safeNameOffset + nameLen, endOffset ?? (safeNameOffset + nameLen));
    const selStart = document.positionAt(safeNameOffset);
    const selEnd = document.positionAt(safeNameOffset + nameLen);
    const selectionRange = new vscode.Range(selStart, selEnd);
    const rawRange = new vscode.Range(document.positionAt(safeStart), document.positionAt(safeEnd));
    const range = clampRange(rawRange, selectionRange);
    const sk = symbolKindToVscode(kind, typeKind);
    const DS = vscode.DocumentSymbol;
    if (typeof DS === 'function') {
        return new DS(name, detail || '', sk, range, selectionRange);
    }
    return {name, detail: detail || '', kind: sk, range, selectionRange, children: []};
}

class RtlDocumentSymbolProvider {
    provideDocumentSymbols(document) {
        const structure = getParsedDocument(document);
        const topSymbols = [];

        const pushContainerChildren = (parentSymbol, containerName, containerKind, instances = []) => {
            const seenChildren = new Set();
            const typedefNodes = [];
            const pendingEnumMembers = [];
            for (const sym of structure.symbols || []) {
                if (sym.container !== containerName || sym.containerKind !== containerKind) continue;
                const key = `${sym.kind}:${sym.name}:${sym.nameOffset}`;
                if (seenChildren.has(key)) continue;
                seenChildren.add(key);
                const detail = sym.kind === 'enum_member' && sym.parentType ? sym.parentType : (sym.signature || sym.kind);
                const node = makeDocumentSymbol(
                    document,
                    sym.name,
                    detail,
                    sym.kind,
                    sym.typeKind,
                    sym.offset ?? sym.nameOffset,
                    sym.endOffset ?? ((sym.nameOffset || 0) + sym.name.length),
                    sym.nameOffset
                );
                if (sym.kind === 'enum_member' && sym.parentType) {
                    pendingEnumMembers.push({sym, node});
                } else {
                    parentSymbol.children.push(node);
                    if (sym.kind === 'typedef') typedefNodes.push({sym, node});
                }
            }
            for (const {sym, node} of pendingEnumMembers) {
                const owner = typedefNodes.find(item => item.sym.name === sym.parentType
                    && item.sym.offset != null && item.sym.endOffset != null
                    && sym.nameOffset >= item.sym.offset && sym.nameOffset <= item.sym.endOffset);
                if (owner) owner.node.children.push(node);
                else parentSymbol.children.push(node);
            }
            for (const inst of instances) {
                parentSymbol.children.push(makeDocumentSymbol(
                    document,
                    inst.instanceName,
                    inst.typeName,
                    'instance',
                    null,
                    inst.typeOffset,
                    (inst.connectionClose ?? (inst.instanceNameOffset + inst.instanceName.length)) + 1,
                    inst.instanceNameOffset
                ));
            }
            parentSymbol.children.sort((a, b) => a.selectionRange.start.line - b.selectionRange.start.line
                || a.selectionRange.start.character - b.selectionRange.start.character);
        };

        for (const mod of structure.modules || []) {
            const modSym = makeDocumentSymbol(
                document,
                mod.name,
                'module',
                'module',
                null,
                mod.offset,
                mod.endOffset,
                mod.nameOffset
            );
            pushContainerChildren(modSym, mod.name, 'module', mod.instances || []);
            topSymbols.push(modSym);
        }

        for (const pkg of structure.packages || []) {
            const pkgSym = makeDocumentSymbol(
                document,
                pkg.name,
                'package',
                'package',
                null,
                pkg.offset,
                pkg.endOffset,
                pkg.nameOffset
            );
            pushContainerChildren(pkgSym, pkg.name, 'package');
            topSymbols.push(pkgSym);
        }

        for (const iface of structure.interfaces || []) {
            const ifaceSym = makeDocumentSymbol(
                document,
                iface.name,
                'interface',
                'interface',
                null,
                iface.offset,
                iface.endOffset,
                iface.nameOffset
            );
            pushContainerChildren(ifaceSym, iface.name, 'interface');
            topSymbols.push(ifaceSym);
        }

        for (const sym of structure.symbols || []) {
            if (sym.container !== null && sym.containerKind !== null) continue;
            if (sym.kind === 'module' || sym.kind === 'package' || sym.kind === 'interface') continue;
            const detail = sym.kind === 'enum_member' && sym.parentType ? sym.parentType : (sym.signature || sym.kind);
            topSymbols.push(makeDocumentSymbol(
                document,
                sym.name,
                detail,
                sym.kind,
                sym.typeKind,
                sym.offset ?? sym.nameOffset,
                sym.endOffset ?? ((sym.nameOffset || 0) + sym.name.length),
                sym.nameOffset
            ));
        }

        topSymbols.sort((a, b) => a.selectionRange.start.line - b.selectionRange.start.line
            || a.selectionRange.start.character - b.selectionRange.start.character);
        return topSymbols;
    }
}

async function readTextForReferenceScan(uri, activeDocument) {
    const key = uriFileKey(uri);
    if (activeDocument && uriFileKey(activeDocument.uri) === key) {
        return activeDocument.getText();
    }
    const openDoc = getOpenRtlDocumentByKey(key);
    if (openDoc && typeof openDoc.getText === 'function') {
        return openDoc.getText();
    }
    if (vscode.workspace && vscode.workspace.fs && typeof vscode.workspace.fs.readFile === 'function') {
        try {
            return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
        } catch {}
    }
    const fsPath = getUriPath(uri);
    if (fsPath && fs.existsSync(fsPath)) {
        try {
            return fs.readFileSync(fsPath, 'utf8');
        } catch {}
    }
    return null;
}

const MAX_REFERENCE_SCAN_FILES = 2000;
const MAX_REFERENCE_RESULTS = 500;

function collectWordMatchesInText(text, word, options = {}) {
    // maskNonCode strips // comments, /* */ comments, and "..." strings while preserving `define/`MACRO lines.
    const scanText = maskNonCode(text);
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g');
    const startOffset = options.startOffset ?? 0;
    const endOffset = options.endOffset ?? scanText.length;
    const maxMatches = options.maxMatches ?? MAX_REFERENCE_RESULTS;
    re.lastIndex = startOffset;
    const matches = [];
    let m;
    while ((m = re.exec(scanText)) && m.index < endOffset) {
        if (options.isMacro) {
            const before = scanText.slice(Math.max(0, m.index - 16), m.index);
            if (scanText[m.index - 1] !== '`' && !/`(?:define|ifdef|ifndef|elsif|undef)\s+$/.test(before)) {
                continue;
            }
        }
        matches.push(m.index);
        if (matches.length >= maxMatches) break;
    }
    return matches;
}

class RtlReferenceProvider {
    constructor(moduleIndex, findLocalDefinition, includeResolver) {
        this.moduleIndex = moduleIndex;
        this.findLocalDefinition = findLocalDefinition;
        this.includeResolver = includeResolver;
    }

    async provideReferences(document, position, context, token) {
        const includeDeclaration = !context || context.includeDeclaration !== false;
        const text = document.getText();
        const structure = getParsedDocument(document, text);
        const offset = document.offsetAt(position);

        // Case 1: cursor on `include "..." -> find all files including this target
        const incItem = findIncludeAtPosition(structure, position);
        if (incItem) {
            const index = await this.moduleIndex.get();
            if (token && token.isCancellationRequested) return [];
            const hit = resolveIncludeEntry(incItem, document.uri, index, this.includeResolver);
            if (!hit) return [];
            const locations = [];
            for (const [fileKey, edges] of index.includeEdges || []) {
                for (const edge of edges) {
                    if (edge.fileKey === hit.fileKey) {
                        const fileData = index.filesByPath.get(fileKey);
                        const uri = fileData?.uri || toFileUri(fileKey);
                        locations.push(new vscode.Location(uri, new vscode.Range(
                            new vscode.Position(edge.includeEntry.line, edge.includeEntry.pathStartCol),
                            new vscode.Position(edge.includeEntry.line, edge.includeEntry.pathEndCol)
                        )));
                    }
                }
            }
            if (!locations.length) {
                locations.push(new vscode.Location(document.uri, new vscode.Range(
                    new vscode.Position(incItem.line, incItem.pathStartCol),
                    new vscode.Position(incItem.line, incItem.pathEndCol)
                )));
            }
            return locations;
        }

        const wordInfo = findWordAtPosition(document, position);
        if (!wordInfo) return [];
        const {word, isMacro} = wordInfo;
        const resolved = await resolveSymbolTarget(document, position, this.moduleIndex, this.findLocalDefinition, this.includeResolver, {structure});
        if (token && token.isCancellationRequested) return [];

        const locations = [];
        const seenLocations = new Set();
        const addLocation = (uri, pos, len) => {
            const k = `${uri.toString()}@${pos.line}:${pos.character}`;
            if (seenLocations.has(k)) return;
            seenLocations.add(k);
            locations.push(new vscode.Location(uri, new vscode.Range(pos, new vscode.Position(pos.line, pos.character + len))));
        };

        const targetUriKey = resolved?.uri ? uriFileKey(resolved.uri) : uriFileKey(document.uri);
        const targetPos = resolved?.position || null;
        const isSameDeclPos = (uri, pos) => !includeDeclaration && targetPos
            && uriFileKey(uri) === targetUriKey
            && pos.line === targetPos.line
            && pos.character === targetPos.character;

        // Case 2: local symbol inside module or function/task (not exported by svh/package/module/interface)
        const targetIsHeaderExport = resolved?.symbol && resolved.symbol.container === null && /\.(svh|vh)$/i.test(getUriPath(resolved.uri || document.uri));
        const targetIsWorkspaceTopKind = resolved && ['module', 'interface', 'package', 'modport'].includes(resolved.kind);
        const targetInPackage = resolved?.symbol?.containerKind === 'package' || (resolved?.container && resolved.container.symbols);

        const curKey = uriFileKey(document.uri);
        const isInHeaderFile = /\.(svh|vh)$/i.test(getUriPath(document.uri));
        const cursorSymbolHere = (structure.symbols || []).find(s => s.name === word && s.line === position.line);

        if (resolved?.isLocal && !targetIsHeaderExport && !targetIsWorkspaceTopKind && !targetInPackage && !(isInHeaderFile && cursorSymbolHere?.container === null)) {
            const isMacroSymbol = isMacro || resolved?.kind === 'define';
            const routines = (structure.symbols || []).filter(s => (s.kind === 'function' || s.kind === 'task') && s.offset != null && s.endOffset != null);
            const encRoutine = routines.find(r => offset >= r.offset && offset <= r.endOffset);
            const encContainer = [...(structure.modules || []), ...(structure.packages || []), ...(structure.interfaces || [])]
                .find(c => offset >= c.offset && offset <= c.endOffset);
            const macroAtFileTop = isMacroSymbol && (!resolved?.symbol || resolved.symbol.container === null);
            const startOffset = macroAtFileTop ? 0 : (encRoutine ? encRoutine.offset : (encContainer ? encContainer.offset : 0));
            const endOffset = macroAtFileTop ? text.length : (encRoutine ? encRoutine.endOffset : (encContainer ? encContainer.endOffset : text.length));
            const toPosition = offsetVal => document.positionAt(offsetVal);
            for (const matchOffset of collectWordMatchesInText(text, word, {
                startOffset,
                endOffset,
                isMacro: isMacroSymbol,
                maxMatches: MAX_REFERENCE_RESULTS
            })) {
                const pos = toPosition(matchOffset);
                if (isSameDeclPos(document.uri, pos)) continue;
                addLocation(document.uri, pos, word.length);
                if (locations.length >= MAX_REFERENCE_RESULTS) break;
            }
            return locations;
        }

        // Case 3: workspace-wide / header-host-scoped references
        const index = await this.moduleIndex.get();
        if (token && token.isCancellationRequested) return [];
        const candidateFiles = [];
        const candidateKeys = new Set();
        const maxScanFiles = Math.min(getIndexLimit(), MAX_REFERENCE_SCAN_FILES);
        const addCandidateFile = fileRecord => {
            if (!fileRecord || candidateKeys.has(fileRecord.fileKey)) return;
            if (candidateFiles.length >= maxScanFiles) return;
            candidateKeys.add(fileRecord.fileKey);
            candidateFiles.push(fileRecord);
        };

        if (targetIsHeaderExport || (isInHeaderFile && cursorSymbolHere?.container === null)) {
            const headerKey = resolved?.uri ? uriFileKey(resolved.uri) : curKey;
            const headerRecord = index.filesByPath?.get(headerKey);
            if (headerRecord) addCandidateFile(headerRecord);
            // BFS reverse include edges to find all files that include this header
            const queue = [headerKey];
            const visitedHeaders = new Set([headerKey]);
            while (queue.length && candidateFiles.length < maxScanFiles) {
                const k = queue.shift();
                const includers = index.includedByFile?.get(k);
                if (!includers) continue;
                for (const hostKey of includers) {
                    const rec = index.filesByPath?.get(hostKey);
                    if (rec) addCandidateFile(rec);
                    if (!visitedHeaders.has(hostKey)) {
                        visitedHeaders.add(hostKey);
                        queue.push(hostKey);
                    }
                    if (candidateFiles.length >= maxScanFiles) break;
                }
            }
        } else {
            for (const fileRecord of index.filesByPath?.values() || []) {
                addCandidateFile(fileRecord);
                if (candidateFiles.length >= maxScanFiles) break;
            }
        }

        const currentRecord = index.filesByPath?.get(curKey);
        if (!currentRecord) {
            addCandidateFile({uri: document.uri, fsPath: getUriPath(document.uri), fileKey: curKey});
        }

        const isMacroSymbol = isMacro || resolved?.kind === 'define';
        for (const fileRecord of candidateFiles) {
            if (token && token.isCancellationRequested) break;
            if (locations.length >= MAX_REFERENCE_RESULTS) break;
            const fileText = await readTextForReferenceScan(fileRecord.uri, document);
            if (!fileText) continue;
            const toPosition = createPositionAt(fileText);
            for (const matchOffset of collectWordMatchesInText(fileText, word, {
                isMacro: isMacroSymbol,
                maxMatches: MAX_REFERENCE_RESULTS - locations.length
            })) {
                const pos = toPosition(matchOffset);
                if (isSameDeclPos(fileRecord.uri, pos)) continue;
                addLocation(fileRecord.uri, pos, word.length);
                if (locations.length >= MAX_REFERENCE_RESULTS) break;
            }
        }
        return locations;
    }
}

function localDefinitions(document, structure) {
    const byName = new Map();
    for (const moduleInfo of structure.modules) {
        byName.set(
            moduleInfo.name,
            asDefinition(document.uri, document.getText(), moduleInfo, offset => document.positionAt(offset))
        );
    }
    return byName;
}

class PortDirectionInlayProvider {
    constructor(moduleIndex) {
        this.moduleIndex = moduleIndex;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeInlayHints = this.emitter.event;
    }

    dispose() {
        this.emitter.dispose();
    }

    refresh() {
        this.emitter.fire();
    }

    async provideInlayHints(document, range, token) {
        const enabled = vscode.workspace.getConfiguration('verilogInstantiate').get('enablePortDirectionHints', false);
        if (!enabled) return [];

        const structure = getParsedDocument(document);
        const localByName = localDefinitions(document, structure);
        const index = await this.moduleIndex.get();
        if (token.isCancellationRequested) return [];

        const hints = [];
        for (const moduleInfo of structure.modules) {
            for (const instance of moduleInfo.instances) {
                for (const parameter of instance.parameterConnections || []) {
                    appendConnectionHints(
                        hints,
                        document,
                        range,
                        parameter,
                        formatParameterHint(),
                        `${instance.typeName}.${parameter.portName} — parameter`
                    );
                }
                const definition = localByName.get(instance.typeName)
                    || selectClosestDefinition(index.byName.get(instance.typeName), document.uri);
                if (!definition) continue;
                const ports = new Map(definition.ports.map(port => [port.name, port]));
                for (const connection of instance.connections) {
                    const port = ports.get(connection.portName);
                    if (!port) continue;
                    appendConnectionHints(
                        hints,
                        document,
                        range,
                        connection,
                        formatDirectionHint(port.direction),
                        `${instance.typeName}.${connection.portName} — ${port.direction}`
                    );
                }
            }
        }
        return hints;
    }
}

function moduleHasChildren(definition, index) {
    return definition.instances.some(instance => index.byName.has(instance.typeName));
}

function moduleLocationCommand(definition) {
    const selection = new vscode.Range(definition.namePosition, definition.namePosition);
    return {
        command: 'vscode.open',
        title: '打开模块定义',
        arguments: [definition.uri, {selection}]
    };
}

class ModuleHierarchyProvider {
    constructor(moduleIndex) {
        this.moduleIndex = moduleIndex;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.emitter.event;
    }

    dispose() {
        this.emitter.dispose();
    }

    refresh() {
        this.emitter.fire();
    }

    getActiveDefinition() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !isRtlDocument(editor.document)) return null;
        const text = editor.document.getText();
        const structure = getParsedDocument(editor.document, text);
        const offset = editor.document.offsetAt(editor.selection.active);
        const moduleInfo = structure.modules.find(module => offset >= module.nameOffset && offset <= module.endOffset)
            || structure.modules[0];
        return moduleInfo
            ? asDefinition(editor.document.uri, text, moduleInfo, value => editor.document.positionAt(value))
            : null;
    }

    getTreeItem(element) {
        const state = element.hasChildren && !element.cycle
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None;
        const label = element.kind === 'module'
            ? element.definition.name
            : `${element.instance.instanceName} : ${element.instance.typeName}`;
        const item = new vscode.TreeItem(label, state);
        item.description = path.basename(element.definition.uri.fsPath || element.definition.uri.path);
        item.tooltip = `${label}\n${element.definition.uri.fsPath || element.definition.uri.toString()}`;
        item.command = moduleLocationCommand(element.definition);
        item.contextValue = element.kind === 'module' ? 'otterModule' : 'otterInstance';
        item.iconPath = new vscode.ThemeIcon(element.kind === 'module' ? 'symbol-class' : 'symbol-field');
        return item;
    }

    getParent(element) {
        return element.parent;
    }

    async getChildren(element) {
        const index = await this.moduleIndex.get();
        if (!element) {
            const definition = this.getActiveDefinition();
            if (!definition) return [];
            return [{
                kind: 'module',
                definition,
                ancestry: [definition.name],
                cycle: false,
                hasChildren: moduleHasChildren(definition, index)
            }];
        }

        if (element.cycle) return [];
        const children = [];
        for (const instance of element.definition.instances) {
            const definition = selectClosestDefinition(index.byName.get(instance.typeName), element.definition.uri);
            if (!definition) continue;
            const cycle = element.ancestry.includes(definition.name);
            children.push({
                kind: 'instance',
                definition,
                instance,
                parent: element,
                ancestry: [...element.ancestry, definition.name],
                cycle,
                hasChildren: !cycle && moduleHasChildren(definition, index)
            });
        }
        return children.sort((a, b) => a.instance.instanceName.localeCompare(b.instance.instanceName));
    }
}

function registerWorkspaceFeatures(context, findLocalDefinition, findXvlog) {
    const includeResolver = createIncludeResolver();
    const moduleIndex = new WorkspaceModuleIndex(findXvlog, includeResolver);
    const inlayProvider = new PortDirectionInlayProvider(moduleIndex);
    const hierarchyProvider = new ModuleHierarchyProvider(moduleIndex);
    const linkProvider = new RtlDocumentLinkProvider(moduleIndex, includeResolver);
    const symbolProvider = new RtlDocumentSymbolProvider();
    const referenceProvider = new RtlReferenceProvider(moduleIndex, findLocalDefinition, includeResolver);

    let hierarchyRefreshTimer = null;
    const scheduleHierarchyRefresh = () => {
        if (hierarchyRefreshTimer) clearTimeout(hierarchyRefreshTimer);
        hierarchyRefreshTimer = setTimeout(() => {
            hierarchyRefreshTimer = null;
            hierarchyProvider.refresh();
        }, 100);
    };
    const refresh = uri => {
        const changedPath = getUriPath(uri);
        moduleIndex.invalidate(changedPath || undefined, {clearStale: !uri});
        inlayProvider.refresh();
        hierarchyProvider.refresh();
    };
    const updateRefresh = (uri, options) => {
        moduleIndex.updateFile(uri, options);
        inlayProvider.refresh();
        hierarchyProvider.refresh();
    };
    const removeRefresh = uri => {
        moduleIndex.removeFile(uri);
        inlayProvider.refresh();
        hierarchyProvider.refresh();
    };

    context.subscriptions.push(inlayProvider, hierarchyProvider);
    context.subscriptions.push(vscode.languages.registerDefinitionProvider(RTL_SELECTOR, {
        provideDefinition(document, position) {
            return provideWorkspaceDefinition(document, position, moduleIndex, findLocalDefinition, includeResolver);
        }
    }));
    if (typeof vscode.languages.registerDocumentLinkProvider === 'function') {
        context.subscriptions.push(vscode.languages.registerDocumentLinkProvider(RTL_SELECTOR, linkProvider));
    }
    if (typeof vscode.languages.registerDocumentSymbolProvider === 'function') {
        context.subscriptions.push(vscode.languages.registerDocumentSymbolProvider(RTL_SELECTOR, symbolProvider));
    }
    if (typeof vscode.languages.registerReferenceProvider === 'function') {
        context.subscriptions.push(vscode.languages.registerReferenceProvider(RTL_SELECTOR, referenceProvider));
    }
    context.subscriptions.push(vscode.languages.registerInlayHintsProvider(RTL_SELECTOR, inlayProvider));

    const hierarchyView = vscode.window.createTreeView(HIERARCHY_VIEW_ID, {
        treeDataProvider: hierarchyProvider,
        showCollapseAll: true
    });
    context.subscriptions.push(hierarchyView);
    context.subscriptions.push(vscode.commands.registerCommand('verilog-instantiate.showHierarchy', async () => {
        const roots = await hierarchyProvider.getChildren();
        if (!roots.length) {
            vscode.window.showInformationMessage('当前编辑器没有可显示的 Verilog/SystemVerilog module');
            return;
        }
        hierarchyProvider.refresh();
        await hierarchyView.reveal(roots[0], {select: true, focus: true, expand: 1});
    }));
    context.subscriptions.push(vscode.commands.registerCommand('verilog-instantiate.refreshHierarchy', () => refresh()));

    const watcher = vscode.workspace.createFileSystemWatcher(RTL_FILE_GLOB);
    const metadataWatcher = vscode.workspace.createFileSystemWatcher(VENDOR_METADATA_GLOB);
    const projectWatcher = vscode.workspace.createFileSystemWatcher(PROJECT_METADATA_GLOB);
    context.subscriptions.push(
        watcher,
        watcher.onDidCreate(uri => updateRefresh(uri)),
        watcher.onDidChange(uri => updateRefresh(uri)),
        watcher.onDidDelete(uri => removeRefresh(uri)),
        metadataWatcher,
        metadataWatcher.onDidCreate(uri => updateRefresh(uri)),
        metadataWatcher.onDidChange(uri => updateRefresh(uri)),
        metadataWatcher.onDidDelete(uri => removeRefresh(uri)),
        projectWatcher,
        projectWatcher.onDidCreate(refresh),
        projectWatcher.onDidChange(refresh),
        projectWatcher.onDidDelete(refresh),
        vscode.workspace.onDidSaveTextDocument(document => {
            if (isRtlDocument(document) || isVendorMetadataDocument(document)) {
                updateRefresh(document.uri, {document});
            } else if (isProjectMetadataDocument(document)) {
                refresh(document.uri);
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => refresh()),
        vscode.window.onDidChangeActiveTextEditor(scheduleHierarchyRefresh),
        vscode.window.onDidChangeTextEditorSelection(scheduleHierarchyRefresh),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('verilogInstantiate.enablePortDirectionHints')) inlayProvider.refresh();
            if (event.affectsConfiguration('verilogInstantiate.workspaceIndexMaxFiles')
                || event.affectsConfiguration('verilogInstantiate.workspaceIndexMaxFileSizeKB')
                || event.affectsConfiguration('verilogInstantiate.workspaceIndexExclude')
                || event.affectsConfiguration('verilogInstantiate.includePaths')) refresh();
        }),
        {dispose() { if (hierarchyRefreshTimer) clearTimeout(hierarchyRefreshTimer); }}
    );

    return {
        moduleIndex,
        includeResolver,
        inlayProvider,
        hierarchyProvider,
        hierarchyView,
        linkProvider,
        symbolProvider,
        referenceProvider,
        refresh
    };
}

function collectDependenciesFromStructure(structure, sourceUri, sourceText, index, includeResolver, visitedKeys, collected) {
    const selfKey = uriFileKey(sourceUri);
    const queue = [];
    const seenPkg = new Set();
    const seenIface = new Set();

    const enqueuePackage = pkgName => {
        if (!pkgName || seenPkg.has(pkgName)) return;
        seenPkg.add(pkgName);
        const pkgs = (index.packagesByName && index.packagesByName.get(pkgName)) || [];
        const selected = selectClosestDefinition(pkgs, sourceUri || {fsPath: '', path: ''});
        if (selected && selected.uri) queue.push(selected.uri);
    };

    const enqueueInterface = ifaceName => {
        if (!ifaceName || seenIface.has(ifaceName)) return;
        seenIface.add(ifaceName);
        const ifaces = (index.interfacesByName && index.interfacesByName.get(ifaceName)) || [];
        const selected = selectClosestDefinition(ifaces, sourceUri || {fsPath: '', path: ''});
        if (selected && selected.uri) queue.push(selected.uri);
    };

    for (const item of structure?.imports || []) enqueuePackage(item.packageName);
    for (const mod of structure?.modules || []) {
        for (const inst of mod.instances || []) enqueueInterface(inst.typeName);
    }

    const scanText = sourceText || '';
    if (scanText) {
        const masked = maskNonCode(scanText);
        const qualRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\s*::/g;
        let qm;
        while ((qm = qualRe.exec(masked))) enqueuePackage(qm[1]);
        if (index.interfacesByName && index.interfacesByName.size > 0) {
            const idRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\b/g;
            let im;
            while ((im = idRe.exec(masked))) {
                if (im.index > 0 && masked[im.index - 1] === '.') continue;
                if (index.interfacesByName.has(im[1])) enqueueInterface(im[1]);
            }
        }
    }

    if (sourceUri && index.filesByPath) {
        for (const inc of collectTransitiveIncludes(sourceUri, structure, index, includeResolver)) {
            const fileData = getFileDataForKey(inc.fileKey, inc.filePath, index);
            if (!fileData) continue;
            for (const item of fileData.imports || []) enqueuePackage(item.packageName);
            const incText = fileData.text || (inc.filePath && fs.existsSync(inc.filePath) ? (() => {
                try { return fs.readFileSync(inc.filePath, 'utf8'); } catch { return ''; }
            })() : '');
            if (incText) {
                const masked = maskNonCode(incText);
                const qualRe = /\b([A-Za-z_][A-Za-z0-9_$]*)\s*::/g;
                let qm;
                while ((qm = qualRe.exec(masked))) enqueuePackage(qm[1]);
            }
        }
    }

    for (const depUri of queue) {
        const depKey = uriFileKey(depUri);
        const depPath = getUriPath(depUri);
        if (!depPath || !depKey || depKey === selfKey || visitedKeys.has(depKey)) continue;
        visitedKeys.add(depKey);
        const depData = getFileDataForKey(depKey, depPath, index);
        if (depData) {
            const depText = depData.text || (fs.existsSync(depPath) ? (() => {
                try { return fs.readFileSync(depPath, 'utf8'); } catch { return ''; }
            })() : '');
            collectDependenciesFromStructure(depData, depUri, depText, index, includeResolver, visitedKeys, collected);
        }
        collected.push(depPath);
    }
}

function importedPackageFiles(structure, index, sourceUri, options = {}) {
    if (!index) return [];
    const visitedKeys = new Set();
    const selfKey = uriFileKey(sourceUri);
    if (selfKey) visitedKeys.add(selfKey);
    const collected = [];
    let sourceText = options.sourceText || '';
    if (!sourceText && sourceUri) {
        const fsPath = getUriPath(sourceUri);
        if (fsPath && fs.existsSync(fsPath)) {
            try { sourceText = fs.readFileSync(fsPath, 'utf8'); } catch {}
        }
    }
    collectDependenciesFromStructure(
        structure,
        sourceUri,
        sourceText,
        index,
        options.includeResolver,
        visitedKeys,
        collected
    );
    return collected;
}

function findHostFilesForHeader(headerPath, index) {
    if (!headerPath || !index || !index.includedByFile || !index.filesByPath) return [];
    const targetKey = normalizePathKey(headerPath);
    const visited = new Set([targetKey]);
    const queue = [{key: targetKey, depth: 0}];
    const hosts = [];

    while (queue.length) {
        const {key, depth} = queue.shift();
        const includers = index.includedByFile.get(key);
        if (!includers) continue;
        for (const includerKey of includers) {
            if (visited.has(includerKey)) continue;
            visited.add(includerKey);
            const rec = index.filesByPath.get(includerKey);
            if (!rec) continue;
            if (!rec.isHeaderFragment) {
                hosts.push({
                    filePath: rec.fsPath,
                    uri: rec.uri,
                    fileKey: rec.fileKey,
                    depth: depth + 1,
                    isTestbench: /^tb_|_tb\./i.test(path.basename(rec.fsPath || '')),
                    affinity: pathAffinity(toFileUri(headerPath), rec.uri)
                });
            } else {
                queue.push({key: includerKey, depth: depth + 1});
            }
        }
    }

    hosts.sort((a, b) => {
        if (a.depth !== b.depth) return a.depth - b.depth;
        if (a.isTestbench !== b.isTestbench) return Number(a.isTestbench) - Number(b.isTestbench);
        if (b.affinity !== a.affinity) return b.affinity - a.affinity;
        return a.filePath.localeCompare(b.filePath);
    });
    return hosts;
}

module.exports = {
    DEFAULT_RTL_EXCLUDE_GLOB,
    HIERARCHY_VIEW_ID,
    MAX_REFERENCE_RESULTS,
    MAX_REFERENCE_SCAN_FILES,
    ModuleHierarchyProvider,
    PortDirectionInlayProvider,
    RtlDocumentLinkProvider,
    RtlDocumentSymbolProvider,
    RtlReferenceProvider,
    WorkspaceModuleIndex,
    buildIncludeResolverOptions,
    buildLocalFallbackHover,
    clearDocumentParseCache,
    codeFenceLangForPath,
    collectTransitiveIncludes,
    collectWorkspaceCompletionItems,
    compactCodeLine,
    continuationHintPositions,
    findHostFilesForHeader,
    formatDirectionHint,
    formatIncludeSourceLabel,
    formatParameterHint,
    formatRelativeSourcePath,
    getConfiguredIncludePaths,
    getParsedDocument,
    getWorkspaceRoots,
    importedPackageFiles,
    isHeaderFragment,
    isPathInside,
    normalizePathKey,
    preExpandWorkspaceFolders,
    provideWorkspaceDefinition,
    provideWorkspaceHover,
    readCompactDeclaration,
    registerWorkspaceFeatures,
    resolveIncludeEntry,
    resolveSymbolTarget,
    selectClosestDefinition
};

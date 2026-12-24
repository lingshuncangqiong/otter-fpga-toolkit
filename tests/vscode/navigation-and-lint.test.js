'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Module = require('node:module');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');

function createVscodeHarness() {
    class Position {
        constructor(line, character) {
            this.line = line;
            this.character = character;
        }
    }

    class Range {
        constructor(startOrLine, endOrChar, endLine, endChar) {
            if (typeof startOrLine === 'number') {
                this.start = new Position(startOrLine, endOrChar);
                this.end = new Position(endLine, endChar);
            } else {
                this.start = startOrLine;
                this.end = endOrChar;
            }
        }

        contains(posOrRange) {
            if (posOrRange && posOrRange.start && posOrRange.end) {
                return this.contains(posOrRange.start) && this.contains(posOrRange.end);
            }
            const afterStart = posOrRange.line > this.start.line
                || (posOrRange.line === this.start.line && posOrRange.character >= this.start.character);
            const beforeEnd = posOrRange.line < this.end.line
                || (posOrRange.line === this.end.line && posOrRange.character <= this.end.character);
            return afterStart && beforeEnd;
        }
    }

    class Location {
        constructor(uri, rangeOrPosition) {
            this.uri = uri;
            this.range = rangeOrPosition instanceof Range
                ? rangeOrPosition
                : new Range(rangeOrPosition, rangeOrPosition);
        }
    }

    class DocumentLink {
        constructor(range, target) {
            this.range = range;
            this.target = target;
        }
    }

    class DocumentSymbol {
        constructor(name, detail, kind, range, selectionRange) {
            this.name = name;
            this.detail = detail;
            this.kind = kind;
            this.range = range;
            this.selectionRange = selectionRange;
            this.children = [];
        }
    }

    class Hover {
        constructor(contents, range) {
            this.contents = Array.isArray(contents) ? contents : [contents];
            this.range = range;
        }
    }

    class MarkdownString {
        constructor(value = '') {
            this.value = value;
        }
        appendMarkdown(text) {
            this.value += text;
            return this;
        }
        appendCodeblock(code, language = '') {
            this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
            return this;
        }
    }

    class CompletionItem {
        constructor(label, kind) {
            this.label = label;
            this.kind = kind;
        }
    }

    class SnippetString {
        constructor(value = '') {
            this.value = value;
        }
    }

    class InlayHint {
        constructor(position, label, kind) {
            this.position = position;
            this.label = label;
            this.kind = kind;
        }
    }

    class EventEmitter {
        constructor() {
            this.event = () => ({dispose() {}});
        }
        fire() {}
        dispose() {}
    }

    class TreeItem {
        constructor(label, collapsibleState) {
            this.label = label;
            this.collapsibleState = collapsibleState;
        }
    }

    class ThemeIcon {
        constructor(id) {
            this.id = id;
        }
    }

    class DiagnosticRelatedInformation {
        constructor(location, message) {
            this.location = location;
            this.message = message;
        }
    }

    class Diagnostic {
        constructor(range, message, severity) {
            this.range = range;
            this.message = message;
            this.severity = severity;
        }
    }

    const providers = {
        definition: [],
        documentLink: [],
        documentSymbol: [],
        reference: [],
        hover: [],
        completion: []
    };
    const commands = new Map();
    const diagCollections = new Map();
    const messages = {info: [], warn: [], error: []};
    const configValues = {
        verilogInstantiate: {
            tabSize: 4,
            lintTool: 'auto',
            xvlogPath: 'xvlog',
            autoLintOnSave: true,
            lintOnOpen: false,
            lintOnActiveEditorChange: false,
            enableCompletion: true,
            enablePortDirectionHints: false,
            workspaceIndexMaxFiles: 5000,
            workspaceIndexMaxFileSizeKB: 2048,
            workspaceIndexExclude: '',
            iverilogIgnoreMissingModule: true,
            includePaths: []
        },
        otterFpga: {
            enableCodingDiagnostics: false
        }
    };

    const makeUri = fsPath => {
        const norm = String(fsPath || '').replace(/\\/g, '/');
        return {
            scheme: 'file',
            fsPath,
            path: norm.startsWith('/') ? norm : `/${norm}`,
            toString() { return `file:///${norm.replace(/^\/+/, '')}`; }
        };
    };

    const walkFilesForGlob = (roots, globPattern, excludeGlob) => {
        const wantXci = String(globPattern).includes('xci');
        const exts = wantXci ? new Set(['.xci', '.bd']) : new Set(['.v', '.vh', '.sv', '.svh']);
        const out = [];
        const excludedNames = new Set(['.git', 'node_modules', '99_垃圾堆', '99_trash', '.xil', 'xsim.dir', 'work']);
        const visit = dir => {
            if (!fs.existsSync(dir)) return;
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    const lower = entry.name.toLowerCase();
                    if (excludedNames.has(lower) || /\.(runs|gen|cache|ip_user_files)$/.test(lower)) continue;
                    if (excludeGlob && String(excludeGlob).includes(entry.name)) continue;
                    visit(full);
                } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
                    out.push(makeUri(full));
                }
            }
        };
        for (const root of roots) visit(root);
        return out;
    };

    const vscode = {
        Position,
        Range,
        Location,
        DocumentLink,
        DocumentSymbol,
        Hover,
        MarkdownString,
        CompletionItem,
        SnippetString,
        InlayHint,
        InlayHintKind: {Type: 1},
        EventEmitter,
        TreeItem,
        TreeItemCollapsibleState: {None: 0, Collapsed: 1},
        ThemeIcon,
        Diagnostic,
        DiagnosticRelatedInformation,
        DiagnosticSeverity: {Error: 0, Warning: 1, Information: 2, Hint: 3},
        CompletionItemKind: {
            Snippet: 14, Keyword: 13, Variable: 5, Function: 2, Method: 1,
            Constant: 20, EnumMember: 19, Struct: 21, Interface: 7, Module: 8, Property: 9
        },
        SymbolKind: {
            Module: 1, Package: 3, Method: 5, Property: 6, Enum: 9, Interface: 10,
            Function: 11, Variable: 12, Constant: 13, Object: 18, EnumMember: 21, Struct: 22
        },
        TextEdit: {replace: (range, newText) => ({range, newText})},
        Uri: {file: makeUri},
        commands: {
            registerCommand(id, fn) { commands.set(id, fn); return {dispose() { commands.delete(id); }}; }
        },
        languages: {
            registerDefinitionProvider(_sel, p) { providers.definition.push(p); return {dispose() {}}; },
            registerDocumentLinkProvider(_sel, p) { providers.documentLink.push(p); return {dispose() {}}; },
            registerDocumentSymbolProvider(_sel, p) { providers.documentSymbol.push(p); return {dispose() {}}; },
            registerReferenceProvider(_sel, p) { providers.reference.push(p); return {dispose() {}}; },
            registerHoverProvider(_sel, p) { providers.hover.push(p); return {dispose() {}}; },
            registerCompletionItemProvider(_sel, p) { providers.completion.push(p); return {dispose() {}}; },
            registerCodeLensProvider() { return {dispose() {}}; },
            registerInlayHintsProvider() { return {dispose() {}}; },
            createDiagnosticCollection(name) {
                const map = new Map();
                const coll = {
                    name,
                    set(uri, items) { map.set(uri.toString(), items); },
                    get(uri) { return map.get(uri.toString()); },
                    delete(uri) { map.delete(uri.toString()); },
                    clear() { map.clear(); },
                    dispose() { map.clear(); },
                    _map: map
                };
                diagCollections.set(name, coll);
                return coll;
            }
        },
        window: {
            activeTextEditor: null,
            createTreeView() { return {dispose() {}, async reveal() {}}; },
            showInformationMessage(m) { messages.info.push(m); },
            showWarningMessage(m) { messages.warn.push(m); },
            showErrorMessage(m) { messages.error.push(m); },
            onDidChangeActiveTextEditor() { return {dispose() {}}; },
            onDidChangeTextEditorSelection() { return {dispose() {}}; },
            createOutputChannel() { return {appendLine() {}, show() {}, dispose() {}}; }
        },
        workspace: {
            workspaceFolders: [],
            textDocuments: [],
            getConfiguration(section = 'verilogInstantiate') {
                const table = configValues[section] || {};
                return {
                    get(key, fallback) {
                        return key in table && table[key] !== '' ? table[key] : fallback;
                    }
                };
            },
            asRelativePath(uriOrPath) {
                const target = typeof uriOrPath === 'string' ? uriOrPath : (uriOrPath.fsPath || uriOrPath.path || '');
                for (const folder of vscode.workspace.workspaceFolders) {
                    const root = folder.uri.fsPath;
                    const rel = path.relative(root, target);
                    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
                }
                return target;
            },
            fs: {
                async stat(uri) {
                    const s = fs.statSync(uri.fsPath);
                    return {size: s.size};
                },
                async readFile(uri) {
                    return fs.readFileSync(uri.fsPath);
                }
            },
            async findFiles(glob, exclude) {
                const roots = vscode.workspace.workspaceFolders.map(f => f.uri.fsPath);
                return walkFilesForGlob(roots, glob, exclude);
            },
            createFileSystemWatcher() {
                return {
                    dispose() {},
                    onDidCreate() { return {dispose() {}}; },
                    onDidChange() { return {dispose() {}}; },
                    onDidDelete() { return {dispose() {}}; }
                };
            },
            onDidSaveTextDocument() { return {dispose() {}}; },
            onDidOpenTextDocument() { return {dispose() {}}; },
            onDidCloseTextDocument() { return {dispose() {}}; },
            onDidChangeWorkspaceFolders() { return {dispose() {}}; },
            onDidChangeConfiguration() { return {dispose() {}}; }
        }
    };

    const createDocumentFromText = (text, filePath, languageId) => {
        const uri = makeUri(filePath);
        const lines = text.split(/\r?\n/);
        const lineStarts = [0];
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '\n') lineStarts.push(i + 1);
        }
        const positionAt = offset => {
            const clamped = Math.max(0, Math.min(text.length, offset));
            let low = 0;
            let high = lineStarts.length - 1;
            while (low <= high) {
                const mid = (low + high) >> 1;
                if (lineStarts[mid] <= clamped) low = mid + 1;
                else high = mid - 1;
            }
            const line = Math.max(0, high);
            return new Position(line, clamped - lineStarts[line]);
        };
        const offsetAt = pos => {
            const lineStart = lineStarts[Math.max(0, Math.min(lineStarts.length - 1, pos.line))] || 0;
            return lineStart + pos.character;
        };
        return {
            uri,
            languageId: languageId || (/\.svh?$/i.test(filePath) ? 'systemverilog' : 'verilog'),
            lineCount: lines.length,
            isDirty: false,
            getText(range) {
                if (!range) return text;
                return text.slice(offsetAt(range.start), offsetAt(range.end));
            },
            lineAt(idx) { return {text: lines[idx] ?? ''}; },
            positionAt,
            offsetAt,
            getWordRangeAtPosition(position, regex = /[\w`$]+/) {
                const lineText = lines[position.line] || '';
                const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
                let m;
                while ((m = re.exec(lineText))) {
                    const start = m.index;
                    const end = start + m[0].length;
                    if (position.character >= start && position.character <= end) {
                        return new Range(position.line, start, position.line, end);
                    }
                }
                return null;
            }
        };
    };

    const load = Module._load;
    const keysToClear = [
        require.resolve('../../editors/vscode/extension.js'),
        require.resolve('../../editors/vscode/features/workspace-features.js')
    ];
    for (const k of keysToClear) delete require.cache[k];

    Module._load = function(request, parent, isMain) {
        if (request === 'vscode') return vscode;
        if (request === './features/wavedrom-webview') {
            return {registerWaveDromFeatures() {}};
        }
        return load.call(this, request, parent, isMain);
    };

    let extension;
    let workspaceFeatures;
    const context = {subscriptions: []};
    try {
        workspaceFeatures = require('../../editors/vscode/features/workspace-features.js');
        extension = require('../../editors/vscode/extension.js');
        extension.activate(context);
    } finally {
        Module._load = load;
    }

    const dispose = () => {
        for (const sub of context.subscriptions) {
            if (sub && typeof sub.dispose === 'function') sub.dispose();
        }
        for (const k of keysToClear) delete require.cache[k];
    };

    return {
        vscode,
        extension,
        workspaceFeatures,
        providers,
        commands,
        diagCollections,
        configValues,
        messages,
        makeUri,
        createDocumentFromText,
        openDiskDocument: filePath => createDocumentFromText(fs.readFileSync(filePath, 'utf8'), filePath),
        dispose
    };
}

test('多模块 .core 夹具：include DocumentLink/F12、传递 include、Hover、补全、大纲与引用全面联动', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-nav-core-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-nav-core-'}));

    fs.mkdirSync(path.join(tmpRoot, 'common', 'leaf', 'rtl'), {recursive: true});
    fs.mkdirSync(path.join(tmpRoot, 'common', 'mid', 'rtl'), {recursive: true});
    fs.mkdirSync(path.join(tmpRoot, 'app', 'rtl'), {recursive: true});

    const leafSvh = path.join(tmpRoot, 'common', 'leaf', 'rtl', 'leaf_defs.svh');
    fs.writeFileSync(leafSvh, [
        '`define LEAF_CONST 16',
        'localparam integer P_LEAF_OFFSET = 4;',
        'function automatic logic [15:0] scale_q4(',
        '    input logic [15:0] value,',
        '    input integer shift',
        ');',
        '    scale_q4 = value << shift;',
        'endfunction',
        'function automatic logic [15:0] clamp_q4(',
        '    input logic [15:0] value',
        ');',
        '    clamp_q4 = value > 100 ? 16\'d100 : value;',
        'endfunction'
    ].join('\n'), 'utf8');

    const midSvh = path.join(tmpRoot, 'common', 'mid', 'rtl', 'mid_helpers.svh');
    fs.writeFileSync(midSvh, [
        '`include "leaf_defs.svh"',
        'localparam integer P_MID_TAG = 8;',
        'task automatic clear_acc(output logic [15:0] acc);',
        '    acc = 16\'d0;',
        'endtask'
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(tmpRoot, 'common', 'leaf', 'leaf.core'), [
        'CAPI=2:',
        'name: user:rtl:leaf:1.0.0',
        'filesets:',
        '  rtl:',
        '    files:',
        '    - rtl/leaf_defs.svh: {is_include_file: true}'
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(tmpRoot, 'common', 'mid', 'mid.core'), [
        'CAPI=2:',
        'name: user:rtl:mid:1.0.0',
        'filesets:',
        '  rtl:',
        '    depend:',
        '    - user:rtl:leaf:1.0.0',
        '    files:',
        '    - rtl/mid_helpers.svh: {is_include_file: true}'
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(tmpRoot, 'app', 'app.core'), [
        'CAPI=2:',
        'name: user:rtl:app:1.0.0',
        'filesets:',
        '  rtl:',
        '    depend:',
        '    - user:rtl:mid:1.0.0',
        '    files:',
        '    - rtl/app_pkg.sv',
        '    - rtl/app_if.sv',
        '    - rtl/child_unit.v',
        '    - rtl/top_unit.sv'
    ].join('\n'), 'utf8');

    const pkgSv = path.join(tmpRoot, 'app', 'rtl', 'app_pkg.sv');
    fs.writeFileSync(pkgSv, [
        'package app_pkg;',
        '    typedef enum logic [1:0] { S_IDLE, S_RUN } state_t;',
        '    typedef struct packed {',
        '        logic valid;',
        '        logic [7:0] data;',
        '    } pkt_t;',
        '    localparam int P_PKG_VER = 2;',
        '    function automatic int double_it(input int x);',
        '        return x * 2;',
        '    endfunction',
        'endpackage'
    ].join('\n'), 'utf8');

    const ifaceSv = path.join(tmpRoot, 'app', 'rtl', 'app_if.sv');
    fs.writeFileSync(ifaceSv, [
        'interface app_if(input logic i_clk);',
        '    logic vld;',
        '    modport master(output vld);',
        'endinterface'
    ].join('\n'), 'utf8');

    const childV = path.join(tmpRoot, 'app', 'rtl', 'child_unit.v');
    fs.writeFileSync(childV, [
        'module child_unit(',
        '    input  i_clk,',
        '    output o_y',
        ');',
        '    assign o_y = i_clk;',
        'endmodule'
    ].join('\n'), 'utf8');

    const topSv = path.join(tmpRoot, 'app', 'rtl', 'top_unit.sv');
    const topText = [
        'module top_unit(',
        '    input  logic        i_clk,',
        '    app_if.master       m_bus,',
        '    output logic [15:0] o_out',
        ');',
        '    import app_pkg::*;',
        '    `include "mid_helpers.svh"',
        '    state_t r_state = S_IDLE;',
        '    pkt_t   r_pkt;',
        '    logic [15:0] w_scaled;',
        '    assign w_scaled = scale_q4(16\'d5, P_LEAF_OFFSET) + `LEAF_CONST;',
        '    assign o_out = w_scaled + app_pkg::double_it(P_MID_TAG);',
        '    child_unit child_unit_U0(',
        '        .i_clk (i_clk),',
        '        .o_y   (m_bus.vld)',
        '    );',
        'endmodule'
    ].join('\n');
    fs.writeFileSync(topSv, topText, 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];

    const topDoc = harness.openDiskDocument(topSv);
    const leafDoc = harness.openDiskDocument(leafSvh);

    // 1. DocumentLinkProvider on `include inside module
    const links = await harness.providers.documentLink[0].provideDocumentLinks(topDoc, {isCancellationRequested: false});
    assert.equal(links.length, 1);
    assert.equal(path.resolve(links[0].target.fsPath), path.resolve(midSvh));
    assert.equal(links[0].range.start.line, 6);
    assert.match(links[0].tooltip, /\.core 依赖/);

    // 2. F12 on `include directive
    const incDef = await harness.providers.definition[0].provideDefinition(topDoc, new harness.vscode.Position(6, 18));
    assert.equal(path.resolve(incDef[0].uri.fsPath), path.resolve(midSvh));

    // 3. F12 on transitive `include symbols (function, localparam, define)
    const scalePos = new harness.vscode.Position(10, topText.split('\n')[10].indexOf('scale_q4') + 2);
    const scaleDef = await harness.providers.definition[0].provideDefinition(topDoc, scalePos);
    assert.equal(path.resolve(scaleDef[0].uri.fsPath), path.resolve(leafSvh));
    assert.equal(scaleDef[0].range.start.line, 2);

    const leafParamPos = new harness.vscode.Position(10, topText.split('\n')[10].indexOf('P_LEAF_OFFSET') + 2);
    const leafParamDef = await harness.providers.definition[0].provideDefinition(topDoc, leafParamPos);
    assert.equal(path.resolve(leafParamDef[0].uri.fsPath), path.resolve(leafSvh));
    assert.equal(leafParamDef[0].range.start.line, 1);

    const macroPos = new harness.vscode.Position(10, topText.split('\n')[10].indexOf('LEAF_CONST') + 2);
    const macroDef = await harness.providers.definition[0].provideDefinition(topDoc, macroPos);
    assert.equal(path.resolve(macroDef[0].uri.fsPath), path.resolve(leafSvh));
    assert.equal(macroDef[0].range.start.line, 0);

    // 4. findDecl local scope isolation inside multi-function .svh
    const leafLines = fs.readFileSync(leafSvh, 'utf8').split('\n');
    const clampValuePos = new harness.vscode.Position(11, leafLines[11].indexOf('value') + 1);
    const clampValueLoc = harness.extension.__test.findDecl(leafDoc, clampValuePos);
    assert.ok(clampValueLoc);
    assert.equal(clampValueLoc.range.start.line, 9);

    // 5. Hover on cross-file .svh function & .v module (respects target language codeblock)
    const scaleHover = await harness.providers.hover[0].provideHover(topDoc, scalePos);
    assert.ok(scaleHover);
    assert.match(scaleHover.contents[0].value, /```systemverilog/);
    assert.match(scaleHover.contents[0].value, /scale_q4/);
    assert.match(scaleHover.contents[0].value, /leaf_defs\.svh:3/);

    const childPos = new harness.vscode.Position(12, topText.split('\n')[12].indexOf('child_unit') + 2);
    const childHover = await harness.providers.hover[0].provideHover(topDoc, childPos);
    assert.ok(childHover);
    assert.match(childHover.contents[0].value, /```verilog/);
    assert.match(childHover.contents[0].value, /module child_unit/);

    // 6. Completion merges local, transitive include, imported package, workspace types & pkg:: context
    const genCompletions = await harness.providers.completion[0].provideCompletionItems(topDoc, new harness.vscode.Position(10, 4));
    const genLabels = new Set(genCompletions.map(c => c.label));
    for (const expected of ['w_scaled', 'scale_q4', 'P_LEAF_OFFSET', 'clear_acc', 'state_t', 'S_RUN', 'child_unit', 'app_if', 'app_pkg']) {
        assert.ok(genLabels.has(expected), `Completion must include ${expected}`);
    }
    const pkgScopedDoc = harness.createDocumentFromText('module m;\n    int v = app_pkg::\nendmodule\n', topSv);
    const pkgScopedItems = await harness.providers.completion[0].provideCompletionItems(pkgScopedDoc, new harness.vscode.Position(1, 21));
    assert.ok(pkgScopedItems.some(c => c.label === 'double_it'));
    assert.ok(!pkgScopedItems.some(c => c.label === 'always @*'));

    // 7. DocumentSymbolProvider
    const topSymbols = harness.providers.documentSymbol[0].provideDocumentSymbols(topDoc);
    assert.equal(topSymbols.length, 1);
    assert.equal(topSymbols[0].name, 'top_unit');
    assert.ok(topSymbols[0].children.some(c => c.name === 'child_unit_U0' && c.detail === 'child_unit'));
    assert.ok(topSymbols[0].range.contains(topSymbols[0].selectionRange));

    const pkgDoc = harness.openDiskDocument(pkgSv);
    const pkgSymbols = harness.providers.documentSymbol[0].provideDocumentSymbols(pkgDoc);
    assert.equal(pkgSymbols[0].name, 'app_pkg');
    assert.deepEqual(pkgSymbols[0].children.map(c => c.name), ['state_t', 'pkt_t', 'P_PKG_VER', 'double_it']);
    assert.deepEqual(pkgSymbols[0].children[0].children.map(c => c.name), ['S_IDLE', 'S_RUN']);

    // 8. ReferenceProvider across host + .svh & includeDeclaration flag
    const refsWithDecl = await harness.providers.reference[0].provideReferences(
        topDoc, scalePos, {includeDeclaration: true}, {isCancellationRequested: false}
    );
    const refsNoDecl = await harness.providers.reference[0].provideReferences(
        topDoc, scalePos, {includeDeclaration: false}, {isCancellationRequested: false}
    );
    assert.equal(refsWithDecl.length, 3); // 1 decl + 1 body assignment in leaf_defs.svh + 1 call in top_unit.sv
    assert.equal(refsNoDecl.length, 2);

    // 9. Invalidation propagates to includeResolver and index on file change + circular include protection
    fs.writeFileSync(leafSvh, fs.readFileSync(leafSvh, 'utf8') + '\nlocalparam integer P_NEW_SYM = 99;\n', 'utf8');
    await harness.commands.get('verilog-instantiate.refreshHierarchy')();
    const updatedTop = harness.createDocumentFromText(topText + '\n// P_NEW_SYM\n', topSv);
    const newSymLine = updatedTop.lineCount - 2;
    const newSymDef = await harness.providers.definition[0].provideDefinition(
        updatedTop,
        new harness.vscode.Position(newSymLine, updatedTop.lineAt(newSymLine).text.indexOf('P_NEW_SYM') + 2)
    );
    assert.ok(newSymDef);
    assert.equal(path.resolve(newSymDef[0].uri.fsPath), path.resolve(leafSvh));

    // Circular include guard (a.svh <-> b.svh) must not loop infinitely
    const cycA = path.join(tmpRoot, 'app', 'rtl', 'cyc_a.svh');
    const cycB = path.join(tmpRoot, 'app', 'rtl', 'cyc_b.svh');
    fs.writeFileSync(cycA, '`include "cyc_b.svh"\nlocalparam int P_CYC_A = 1;\n', 'utf8');
    fs.writeFileSync(cycB, '`include "cyc_a.svh"\nlocalparam int P_CYC_B = 2;\n', 'utf8');
    const cycTop = harness.createDocumentFromText('module cyc_top;\n`include "cyc_a.svh"\nint x = P_CYC_B;\nendmodule\n', path.join(tmpRoot, 'app', 'rtl', 'cyc_top.sv'));
    const cycDef = await harness.providers.definition[0].provideDefinition(cycTop, new harness.vscode.Position(2, 10));
    assert.equal(path.resolve(cycDef[0].uri.fsPath), path.resolve(cycB));

    // Angle-bracket `include <...> DocumentLink
    const angleTop = harness.createDocumentFromText('module angle_top;\n`include <leaf_defs.svh>\nendmodule\n', path.join(tmpRoot, 'app', 'rtl', 'angle_top.sv'));
    const angleLinks = await harness.providers.documentLink[0].provideDocumentLinks(angleTop, {isCancellationRequested: false});
    assert.equal(angleLinks.length, 1);
    assert.equal(path.resolve(angleLinks[0].target.fsPath), path.resolve(leafSvh));
});

test('findDecl 支持 typedef/struct/enum/`define/function automatic/task automatic 与 1 字符局部参数', t => {
    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    const svCode = [
        '`define WIDTH_VAL 8',
        'module sv_decls;',
        '    typedef enum logic [1:0] { E_IDLE, E_RUN } state_t;',
        '    typedef struct packed {',
        '        logic [`WIDTH_VAL-1:0] payload;',
        '    } frame_t;',
        '    function automatic void log_val(input int x);',
        '        int y;',
        '        y = x + 1;',
        '    endfunction',
        '    function state_t next_st(input state_t cur);',
        '        return cur;',
        '    endfunction',
        '    task automatic run_seq(input int n);',
        '        int k;',
        '        k = n;',
        '    endtask',
        '    frame_t r_frame;',
        '    state_t r_st;',
        '    always_comb begin',
        '        r_st = next_st(E_RUN);',
        '        log_val(`WIDTH_VAL);',
        '        run_seq(1);',
        '    end',
        'endmodule'
    ].join('\n');
    const doc = harness.createDocumentFromText(svCode, 'C:/rtl/sv_decls.sv');
    const find = (lineIdx, token) => {
        const col = doc.lineAt(lineIdx).text.indexOf(token) + 1;
        return harness.extension.__test.findDecl(doc, new harness.vscode.Position(lineIdx, col));
    };

    assert.equal(find(4, 'WIDTH_VAL').range.start.line, 0);
    assert.equal(find(17, 'frame_t').range.start.line, 5);
    assert.equal(find(18, 'state_t').range.start.line, 2);
    assert.equal(find(20, 'E_RUN').range.start.line, 2);
    assert.equal(find(20, 'next_st').range.start.line, 10);
    assert.equal(find(21, 'log_val').range.start.line, 6);
    assert.equal(find(22, 'run_seq').range.start.line, 13);
    assert.equal(find(8, 'x').range.start.line, 6);
    assert.equal(find(8, 'y').range.start.line, 7);
    assert.equal(find(15, 'n').range.start.line, 13);
});

test('findIncludePaths 展开 ${workspaceFolder}/相对路径并保留配置同时追加 .core/.f 自动发现目录', t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-incpaths-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-incpaths-'}));

    const userInc = path.join(tmpRoot, 'custom_inc');
    const relInc = path.join(tmpRoot, 'shared_inc');
    const coreInc = path.join(tmpRoot, 'dep_core', 'rtl');
    const appDir = path.join(tmpRoot, 'app', 'rtl');
    fs.mkdirSync(userInc, {recursive: true});
    fs.mkdirSync(relInc, {recursive: true});
    fs.mkdirSync(coreInc, {recursive: true});
    fs.mkdirSync(appDir, {recursive: true});

    fs.writeFileSync(path.join(coreInc, 'dep_defs.svh'), 'localparam int P_D = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'dep_core', 'dep.core'), 'CAPI=2:\nname: user:rtl:dep:1.0.0\nfilesets:\n  rtl:\n    files:\n    - rtl/dep_defs.svh: {is_include_file: true}\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'app', 'app.core'), 'CAPI=2:\nname: user:rtl:app:1.0.0\nfilesets:\n  rtl:\n    depend:\n    - user:rtl:dep:1.0.0\n    files:\n    - rtl/main.sv\n', 'utf8');
    const mainSv = path.join(appDir, 'main.sv');
    fs.writeFileSync(mainSv, 'module main;\n`include "dep_defs.svh"\nendmodule\n', 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];
    harness.configValues.verilogInstantiate.includePaths = ['${workspaceFolder}/custom_inc', 'shared_inc'];

    const dirs = harness.extension.__test.findIncludePaths(mainSv);
    assert.ok(dirs.every(d => path.isAbsolute(d)));
    assert.ok(dirs.includes(userInc.replace(/\\/g, '/')));
    assert.ok(dirs.includes(relInc.replace(/\\/g, '/')));
    assert.ok(dirs.includes(coreInc.replace(/\\/g, '/')));
});

test('importedPackageFiles 递归依赖顺序正确且包含 pkg::sym 与 interface', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-imprec-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-imprec-'}));

    const basePkg = path.join(tmpRoot, 'base_pkg.sv');
    const midPkg = path.join(tmpRoot, 'mid_pkg.sv');
    const qualPkg = path.join(tmpRoot, 'qual_pkg.sv');
    const ifFile = path.join(tmpRoot, 'stream_if.sv');
    const hdrFile = path.join(tmpRoot, 'hdr.svh');
    const topFile = path.join(tmpRoot, 'top.sv');

    fs.writeFileSync(basePkg, 'package base_pkg; localparam int P_BASE = 1; endpackage\n', 'utf8');
    fs.writeFileSync(midPkg, 'package mid_pkg; import base_pkg::*; localparam int P_MID = P_BASE; endpackage\n', 'utf8');
    fs.writeFileSync(qualPkg, 'package qual_pkg; typedef logic [7:0] byte_t; endpackage\n', 'utf8');
    fs.writeFileSync(ifFile, 'interface stream_if; logic valid; modport m(output valid); endinterface\n', 'utf8');
    fs.writeFileSync(hdrFile, 'import mid_pkg::*;\n', 'utf8');
    const topCode = [
        'module top(stream_if.m bus);',
        '    `include "hdr.svh"',
        '    qual_pkg::byte_t r_b;',
        'endmodule'
    ].join('\n');
    fs.writeFileSync(topFile, topCode, 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];
    const indexer = new harness.workspaceFeatures.WorkspaceModuleIndex();
    const index = await indexer.get();
    const {parseRtlDocument} = require('../../src/core/rtl/rtl-parser');
    const files = harness.workspaceFeatures.importedPackageFiles(
        parseRtlDocument(topCode),
        index,
        harness.makeUri(topFile),
        {sourceText: topCode}
    ).map(p => path.resolve(p));

    assert.ok(files.includes(path.resolve(basePkg)));
    assert.ok(files.includes(path.resolve(midPkg)));
    assert.ok(files.includes(path.resolve(qualPkg)));
    assert.ok(files.includes(path.resolve(ifFile)));
    assert.ok(files.indexOf(path.resolve(basePkg)) < files.indexOf(path.resolve(midPkg)), 'base_pkg must precede mid_pkg');
});

test('doLint：.svh 宿主反查编译、孤立 .svh 清空诊断、宿主透传被 include 报错、Questa/vlib 两步执行', async t => {
    const EventEmitter = require('node:events');
    const cp = require('node:child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-lint-e2e-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-lint-e2e-'}));

    const binDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(binDir, {recursive: true});
    const fakeXvlog = path.join(binDir, 'xvlog.bat');
    const fakeVlog = path.join(binDir, 'vlog.exe');
    const fakeVlib = path.join(binDir, 'vlib.exe');
    fs.writeFileSync(fakeXvlog, '@echo off\n', 'utf8');
    fs.writeFileSync(fakeVlog, '@echo off\n', 'utf8');
    fs.writeFileSync(fakeVlib, '@echo off\n', 'utf8');

    const usedSvh = path.join(tmpRoot, 'used_defs.svh');
    const orphanSvh = path.join(tmpRoot, 'orphan_defs.svh');
    const hostSv = path.join(tmpRoot, 'host_mod.sv');
    fs.writeFileSync(usedSvh, 'localparam int P_BAD = 1;\n', 'utf8');
    fs.writeFileSync(orphanSvh, 'localparam int P_ORPHAN = 2;\n', 'utf8');
    fs.writeFileSync(hostSv, 'module host_mod;\n`include "used_defs.svh"\nendmodule\n', 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];
    harness.configValues.verilogInstantiate.xvlogPath = fakeXvlog;
    harness.configValues.verilogInstantiate.lintTool = 'xvlog';

    const spawnedCalls = [];
    let spawnHandler = () => ({out: '', code: 0});
    const origSpawn = cp.spawn;
    cp.spawn = (command, args, opts) => {
        spawnedCalls.push({command, args, cwd: opts?.cwd});
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
            const reply = spawnHandler(command, args, opts);
            if (reply.out) child.stdout.emit('data', Buffer.from(reply.out));
            child.emit('close', reply.code ?? 0);
        });
        return child;
    };
    t.after(() => { cp.spawn = origSpawn; });

    const diagColl = harness.vscode.languages.createDiagnosticCollection('test-lint');

    // 1. Orphan .svh clears old diagnostics and does NOT spawn compiler
    const orphanUri = harness.makeUri(orphanSvh);
    diagColl.set(orphanUri, [new harness.vscode.Diagnostic(new harness.vscode.Range(0, 0, 0, 1), 'stale', 0)]);
    harness.extension.__test.doLint(orphanUri, diagColl, true, 'xvlog');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(spawnedCalls.length, 0);
    assert.equal(diagColl.get(orphanUri), undefined);

    // 2. Referenced .svh compiles host_mod.sv and maps .svh diagnostics back to used_defs.svh
    spawnHandler = () => ({
        out: `ERROR: [VRFC 10-2865] bad localparam [${usedSvh}:1]\nERROR: [VRFC 10-9999] host err [${hostSv}:2]\n`,
        code: 1
    });
    const usedUri = harness.makeUri(usedSvh);
    harness.extension.__test.doLint(usedUri, diagColl, true, 'xvlog');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(spawnedCalls.length, 1);
    assert.match(spawnedCalls[0].args.join(' '), /host_mod\.sv/);
    const svhDiags = diagColl.get(usedUri);
    assert.equal(svhDiags.length, 1);
    assert.equal(svhDiags[0].range.start.line, 0);
    assert.equal(svhDiags[0].message, 'bad localparam');

    // 3. Host .sv receives mapped diagnostic with relatedInformation when included .svh errors
    spawnedCalls.length = 0;
    const hostUri = harness.makeUri(hostSv);
    harness.extension.__test.doLint(hostUri, diagColl, true, 'xvlog');
    await new Promise(resolve => setTimeout(resolve, 60));
    const hostDiags = diagColl.get(hostUri);
    assert.equal(hostDiags.length, 2);
    const mappedDiag = hostDiags.find(d => d.message.includes('used_defs.svh:1'));
    assert.ok(mappedDiag);
    assert.equal(mappedDiag.range.start.line, 1);
    assert.equal(mappedDiag.relatedInformation.length, 1);
    assert.equal(path.resolve(mappedDiag.relatedInformation[0].location.uri.fsPath), path.resolve(usedSvh));

    // 4. findModelsimInRoots supports QuestaSim directory names
    const questaVlog = harness.extension.__test.findModelsimInRoots(
        ['C:/'],
        p => p.replace(/\\/g, '/') === 'C:/questasim64_10.6c/win64/vlog.exe',
        () => ['questasim64_10.6c']
    );
    assert.equal(questaVlog.replace(/\\/g, '/'), 'C:/questasim64_10.6c/win64/vlog.exe');

    // 5. runModelsim runs `vlib work` first, then `vlog -sv ...` in temp workDir
    spawnedCalls.length = 0;
    spawnHandler = () => ({out: `** Warning: ${hostSv}(1): port unused\n`, code: 0});
    const seq = harness.extension.__test.nextLintSeq(hostUri);
    const started = harness.extension.__test.runModelsim(
        hostUri,
        diagColl,
        hostSv,
        seq,
        [],
        {vlogExe: fakeVlog, vlibExe: fakeVlib, incPaths: [tmpRoot]}
    );
    assert.equal(started, true);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(spawnedCalls.length, 2);
    assert.equal(path.resolve(spawnedCalls[0].command), path.resolve(fakeVlib));
    assert.deepEqual(spawnedCalls[0].args, ['work']);
    assert.equal(path.resolve(spawnedCalls[1].command), path.resolve(fakeVlog));
    assert.equal(spawnedCalls[0].cwd, spawnedCalls[1].cwd);
    assert.equal(diagColl.get(hostUri)[0].message, 'port unused');
});

test('otter-fpga.checkCodingRules 命令写入 otter-coding-rules 诊断集合，enableCodingDiagnostics 默认关闭', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-coding-rules-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-coding-rules-'}));

    const badSv = path.join(tmpRoot, 'bad_rules.sv');
    const badCode = [
        'module bad_rules(',
        '    input  logic clk,',
        '    output logic out_sig',
        ');',
        '    always_comb begin',
        '        out_sig = clk;',
        '    end',
        'endmodule'
    ].join('\n');
    fs.writeFileSync(badSv, badCode, 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    const doc = harness.openDiskDocument(badSv);
    harness.vscode.window.activeTextEditor = {document: doc};

    const codingColl = harness.diagCollections.get('otter-coding-rules');
    assert.ok(codingColl);
    assert.equal(harness.configValues.otterFpga.enableCodingDiagnostics, false);
    assert.equal(codingColl.get(doc.uri), undefined);

    const res = await harness.commands.get('otter-fpga.checkCodingRules')();
    assert.ok(res.namingCount > 0, 'checkNaming must report clk/out_sig port prefix issues');
    assert.ok(res.commentsCount > 0, 'checkComments must report missing header fields');
    const diags = codingColl.get(doc.uri);
    assert.ok(Array.isArray(diags) && diags.length === res.namingCount + res.commentsCount);
    assert.ok(diags.some(d => d.source === 'Otter / naming' && d.range.start.line === 1));
    assert.ok(diags.some(d => d.source === 'Otter / comments'));
    for (const d of diags) {
        assert.doesNotMatch(d.message, /\brule\d+\b/i, `public diagnostic must not expose internal rule ID: ${d.message}`);
    }
});

test('otter-fpga.checkEdaCompat 命令写入 otter-eda-compat 诊断集合并支持 profile 切换', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-eda-compat-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-eda-compat-'}));

    const svFile = path.join(tmpRoot, 'eda_demo.sv');
    const svCode = [
        'module eda_demo (',
        '    input  logic i_clk,',
        '    output logic o_missing_drv',
        ');',
        '    logic dup_w;',
        '    logic dup_w;',
        '    always_comb begin',
        '        for (int i = 0; i < 4; i++) begin',
        '        end',
        '    end',
        'endmodule'
    ].join('\n');
    fs.writeFileSync(svFile, svCode, 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    const doc = harness.openDiskDocument(svFile);
    harness.vscode.window.activeTextEditor = {document: doc};

    const edaColl = harness.diagCollections.get('otter-eda-compat');
    assert.ok(edaColl);

    const vivadoRes = await harness.commands.get('otter-fpga.checkEdaCompat')();
    assert.equal(vivadoRes.profile, 'vivado');
    assert.ok(vivadoRes.errors >= 1, 'duplicate declaration must be reported as error');
    assert.ok(vivadoRes.warnings >= 1, 'undriven output port must be reported as warning');
    assert.ok(!edaColl.get(doc.uri).some(d => d.code === 'sv-for-inline-decl'), 'vivado profile skips portable SV subset warnings');

    harness.configValues.otterFpga.edaCompatProfile = 'portable';
    const portableRes = await harness.commands.get('otter-fpga.checkEdaCompat')();
    assert.equal(portableRes.profile, 'portable');
    assert.ok(edaColl.get(doc.uri).some(d => d.code === 'sv-for-inline-decl' && d.source === 'Otter / eda-compat'));
});

test('TextMate 语法与 language-configuration 合法性及 SV 关键字/实例/赋值/防误匹配验证', () => {
    const vscodeDir = path.resolve(__dirname, '../../editors/vscode');
    const svGrammar = JSON.parse(fs.readFileSync(path.join(vscodeDir, 'syntaxes', 'systemverilog.tmLanguage.json'), 'utf8'));
    const vGrammar = JSON.parse(fs.readFileSync(path.join(vscodeDir, 'syntaxes', 'verilog.tmLanguage.json'), 'utf8'));
    const langCfg = JSON.parse(fs.readFileSync(path.join(vscodeDir, 'language-configuration.json'), 'utf8'));

    const compileAllRegexes = (obj, fileLabel) => {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
            for (const item of obj) compileAllRegexes(item, fileLabel);
            return;
        }
        for (const key of ['match', 'begin', 'end']) {
            if (typeof obj[key] === 'string') {
                assert.doesNotThrow(() => new RegExp(obj[key]), `${fileLabel} invalid regex for ${key}: ${obj[key]}`);
                assert.doesNotMatch(obj[key], /\(\?<=/, `${fileLabel} must not rely on lookbehind: ${obj[key]}`);
            }
        }
        for (const v of Object.values(obj)) compileAllRegexes(v, fileLabel);
    };
    compileAllRegexes(svGrammar, 'systemverilog.tmLanguage.json');
    compileAllRegexes(vGrammar, 'verilog.tmLanguage.json');

    // SV keywords & decl_types & operators & constants
    const svKw = svGrammar.repository.keywords.patterns.map(p => new RegExp(p.match));
    const svDecl = svGrammar.repository.decl_types.patterns.map(p => new RegExp(p.match));
    for (const word of ['return', 'break', 'continue', 'final', 'fork', 'join', 'join_any', 'join_none', 'disable', 'wait', 'bind', 'inside', 'dist']) {
        assert.ok(svKw.some(re => re.test(word)), `SV keywords must include ${word}`);
    }
    for (const declWord of ['shortint', 'longint', 'packed', 'const']) {
        assert.ok(svDecl.some(re => re.test(declWord)), `SV decl_types must include ${declWord}`);
    }
    assert.ok(svKw.some(re => re.test('extern')), 'SV keyword.other must include extern');

    const opRe = new RegExp(svGrammar.repository.operators.patterns[0].match);
    for (const op of ['::', '|->', '|=>', '+=', '+:', '-:', '==?']) {
        assert.equal(opRe.exec(op)?.[0], op, `SV operators must match ${op}`);
    }

    const constRes = svGrammar.repository.constants.patterns.map(p => new RegExp(p.match));
    assert.ok(constRes.some(re => re.exec("'0")?.[0] === "'0"));
    assert.ok(constRes.some(re => re.exec("64'sd0")?.[0] === "64'sd0"));

    // Preprocessor: `true matches without leading \b bug, `include <...> supported
    const prePatterns = svGrammar.repository.preprocessor.patterns;
    assert.ok(prePatterns.some(p => p.name === 'constant.language.preprocessor' && new RegExp(p.match).test('`true')));
    assert.ok(prePatterns.some(p => new RegExp(p.match).test('`include <pkg/defs.svh>')));

    // Strings handle escaped \"
    assert.ok(svGrammar.repository.strings.patterns[0].patterns.some(p => new RegExp(p.match).test('\\"')));

    // Instantiation highlighting: multi-line #(...) and obj.fn() not matched as port
    const paramInstRule = svGrammar.repository.module_names.patterns.find(p => p.name === 'meta.module.instantiation.parameterized');
    assert.ok(paramInstRule);
    assert.equal(new RegExp(paramInstRule.begin).exec('isp_window_nxn_center_fifo #(')[1], 'isp_window_nxn_center_fifo');
    assert.equal(new RegExp(paramInstRule.end).exec('isp_window_nxn_center_fifo_U0(')[1], 'isp_window_nxn_center_fifo_U0');

    const instPortRe = new RegExp(svGrammar.repository.inst_ports.patterns[0].begin);
    assert.equal(instPortRe.exec('obj.fn(x)'), null);
    assert.equal(instPortRe.exec('    .i_clk (clk)')[2], 'i_clk');

    // return foo(x) is not misidentified as module instantiation
    const nonParamInstRule = svGrammar.repository.module_names.patterns.at(-1);
    assert.equal(new RegExp(nonParamInstRule.match).exec('    return foo(x);'), null);

    // Assignments: assign x[0] = ... and if (w_eol) r_y <= ...
    const assignRe0 = new RegExp(svGrammar.repository.signal_assignments.patterns[0].match);
    assert.equal(assignRe0.exec('assign m_axis_tuser[0] = w_tag;')[3], 'm_axis_tuser');
    const assignRe1 = new RegExp(svGrammar.repository.signal_assignments.patterns[1].match);
    assert.equal(assignRe1.exec('if(w_eol) r_y <= r_y + 1;')[2], 'r_y');

    // P1 #5: no ReDoS on 35 consecutive [0] bracket groups without trailing =/<=
    const redosLine = '    a' + '[0]'.repeat(35) + ';';
    for (const grammar of [svGrammar, vGrammar]) {
        for (const p of grammar.repository.signal_assignments.patterns) {
            const re = new RegExp(p.match);
            const t0 = performance.now();
            const hit = re.exec(redosLine);
            const elapsed = performance.now() - t0;
            assert.equal(hit, null);
            assert.ok(elapsed < 50, `signal_assignments pattern took ${elapsed.toFixed(2)}ms on 35 bracket groups`);
        }
    }

    // P2 #2: multiline port connection closes cleanly at `);` and function return types allow arithmetic ranges
    for (const grammar of [svGrammar, vGrammar]) {
        const mlEnd = new RegExp(grammar.repository.inst_ports.patterns[1].end);
        assert.ok(mlEnd.test(');'), 'multiline port end must stop on );');
        const fnRule = grammar.repository.module_names.patterns.find(p => p.match && p.match.includes('function|task'));
        const fnMatch = new RegExp(fnRule.match).exec('    function automatic logic [P_W-1:0] calc_val(input int x);');
        assert.equal(fnMatch && fnMatch[2], 'calc_val');
    }

    // language-configuration indentation rules
    const incRe = new RegExp(langCfg.indentationRules.increaseIndentPattern);
    const decRe = new RegExp(langCfg.indentationRules.decreaseIndentPattern);
    for (const kw of ['always_ff', 'always_comb', 'function', 'task', 'package', 'interface', 'casex', 'casez']) {
        assert.ok(incRe.test(`    ${kw}`), `increaseIndentPattern must match ${kw}`);
    }
    for (const endKw of ['endfunction', 'endtask', 'endpackage', 'endinterface', 'join_any', 'join_none']) {
        assert.ok(decRe.test(`    ${endKw}`), `decreaseIndentPattern must match ${endKw}`);
    }
});

test('自包含 .core 多模块夹具：模拟 isp_cnr_bilateral 跨目录 include/F12/Hover/补全与 svh 局部作用域精确命中', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-isp-fixture-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-isp-fixture-'}));

    const mathDir = path.join(tmpRoot, 'modules', 'isp', 'common', 'isp_fixed_math');
    const cnrDir = path.join(tmpRoot, 'modules', 'isp', 'isp_cnr_bilateral');
    fs.mkdirSync(path.join(mathDir, 'rtl'), {recursive: true});
    fs.mkdirSync(path.join(cnrDir, 'rtl'), {recursive: true});

    fs.writeFileSync(path.join(mathDir, 'isp_fixed_math.core'), [
        'CAPI=2:',
        'name: user:rtl:isp_fixed_math:0.1.0',
        'filesets:',
        '  rtl:',
        '    files:',
        '    - rtl/isp_fixed_math_functions.svh: {is_include_file: true}'
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(cnrDir, 'isp_cnr_bilateral.core'), [
        'CAPI=2:',
        'name: user:rtl:isp_cnr_bilateral:2.0.0',
        'filesets:',
        '  rtl:',
        '    depend:',
        '    - ^user:rtl:isp_fixed_math:0.1.0',
        '    files:',
        '    - rtl/isp_cnr_bilateral_layout.svh: {is_include_file: true}',
        '    - rtl/isp_cnr_bilateral_filter.sv',
        '    - rtl/isp_cnr_bilateral_axis.sv'
    ].join('\n'), 'utf8');

    const mathSvh = path.join(mathDir, 'rtl', 'isp_fixed_math_functions.svh');
    const mathLines = [
        'localparam integer P_ISP_MATH_RECIP_LATENCY = 9;',
        'function automatic logic [63:0] rne_shift_nonneg(',
        '    input logic [63:0] value,',
        '    input integer shift',
        ');',
        '    rne_shift_nonneg = value >> shift;',
        'endfunction',
        'function automatic logic signed [63:0] rha_shift_signed(',
        '    input logic signed [63:0] value,',
        '    input integer shift',
        ');',
        '    logic [63:0] below_half;',
        '    below_half = $unsigned(value);',
        '    rha_shift_signed = (value >>> shift) + $signed(below_half);',
        'endfunction',
        'function automatic logic [12:0] lin_pow2_ramp_q12(',
        '    input int x,',
        '    input int lo,',
        '    input int hi',
        ');',
        '    lin_pow2_ramp_q12 = 13\'(x - lo + hi);',
        'endfunction'
    ];
    fs.writeFileSync(mathSvh, mathLines.join('\n'), 'utf8');

    const layoutSvh = path.join(cnrDir, 'rtl', 'isp_cnr_bilateral_layout.svh');
    fs.writeFileSync(layoutSvh, 'localparam integer P_INNER_TO_BLEND_DW = 395;\n', 'utf8');

    const filterSv = path.join(cnrDir, 'rtl', 'isp_cnr_bilateral_filter.sv');
    fs.writeFileSync(filterSv, [
        'module isp_cnr_bilateral_filter(input logic i_clk);',
        '`include "isp_cnr_bilateral_layout.svh"',
        'wire [P_INNER_TO_BLEND_DW-1:0] w_inner_to_blend;',
        'endmodule'
    ].join('\n'), 'utf8');

    const axisSv = path.join(cnrDir, 'rtl', 'isp_cnr_bilateral_axis.sv');
    const axisLines = [
        'module isp_cnr_bilateral_axis(input logic i_clk, output logic [12:0] o_hl, output logic [15:0] o_yuv);',
        '`include "isp_fixed_math_functions.svh"',
        'assign o_hl = lin_pow2_ramp_q12(10, 0, 100);',
        'always_comb o_yuv = 16\'(rha_shift_signed(64\'sd4, 1));',
        'endmodule'
    ];
    fs.writeFileSync(axisSv, axisLines.join('\n'), 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];

    const axisDoc = harness.openDiskDocument(axisSv);
    const filterDoc = harness.openDiskDocument(filterSv);
    const mathDoc = harness.openDiskDocument(mathSvh);

    const axisLinks = await harness.providers.documentLink[0].provideDocumentLinks(axisDoc, {isCancellationRequested: false});
    assert.equal(axisLinks.length, 1);
    assert.equal(axisLinks[0].range.start.line, 1);
    assert.equal(path.resolve(axisLinks[0].target.fsPath), path.resolve(mathSvh));
    assert.match(axisLinks[0].tooltip, /\.core 依赖/);

    const incJump = await harness.providers.definition[0].provideDefinition(axisDoc, new harness.vscode.Position(1, 15));
    assert.equal(path.resolve(incJump[0].uri.fsPath), path.resolve(mathSvh));

    const rampPos = new harness.vscode.Position(2, axisDoc.lineAt(2).text.indexOf('lin_pow2_ramp_q12') + 3);
    const rampDef = await harness.providers.definition[0].provideDefinition(axisDoc, rampPos);
    assert.equal(path.resolve(rampDef[0].uri.fsPath), path.resolve(mathSvh));
    assert.equal(rampDef[0].range.start.line, 15);

    const rampHover = await harness.providers.hover[0].provideHover(axisDoc, rampPos);
    assert.ok(rampHover);
    assert.match(rampHover.contents[0].value, /```systemverilog/);
    assert.match(rampHover.contents[0].value, /lin_pow2_ramp_q12/);
    assert.match(rampHover.contents[0].value, /isp_fixed_math_functions\.svh:16/);

    const rhaPos = new harness.vscode.Position(3, axisDoc.lineAt(3).text.indexOf('rha_shift_signed') + 3);
    const rhaDef = await harness.providers.definition[0].provideDefinition(axisDoc, rhaPos);
    assert.equal(path.resolve(rhaDef[0].uri.fsPath), path.resolve(mathSvh));
    assert.equal(rhaDef[0].range.start.line, 7);

    const axisComp = await harness.providers.completion[0].provideCompletionItems(axisDoc, new harness.vscode.Position(2, 10));
    const labels = new Set(axisComp.map(c => c.label));
    assert.ok(labels.has('lin_pow2_ramp_q12'));
    assert.ok(labels.has('rha_shift_signed'));
    assert.ok(labels.has('P_ISP_MATH_RECIP_LATENCY'));

    const layoutDef = await harness.providers.definition[0].provideDefinition(
        filterDoc,
        new harness.vscode.Position(2, filterDoc.lineAt(2).text.indexOf('P_INNER_TO_BLEND_DW') + 3)
    );
    assert.equal(path.resolve(layoutDef[0].uri.fsPath), path.resolve(layoutSvh));
    assert.equal(layoutDef[0].range.start.line, 0);

    // Inside isp_fixed_math_functions.svh, `value` in rha_shift_signed jumps to L9 (0-based 8), not L3 (0-based 2)
    const svhValueDef = harness.extension.__test.findDecl(
        mathDoc,
        new harness.vscode.Position(12, mathDoc.lineAt(12).text.indexOf('value') + 1)
    );
    assert.ok(svhValueDef);
    assert.equal(svhValueDef.range.start.line, 8);
});

test('边界加固：工作区外独立文件不爬盘、junction逃逸拦截、宏引用忽略注释/字符串、脏缓冲规范检查', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-sec-edge-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-sec-edge-'}));

    const wsRoot = path.join(tmpRoot, 'workspace');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(wsRoot, {recursive: true});
    fs.mkdirSync(outsideDir, {recursive: true});

    const escapedSvh = path.join(outsideDir, 'escaped_secret.svh');
    fs.writeFileSync(escapedSvh, 'localparam int P_SECRET = 1;\n', 'utf8');
    const junctionPath = path.join(wsRoot, 'linked_out');
    fs.symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
    t.after(() => { try { fs.unlinkSync(junctionPath); } catch {} });

    const wsTop = path.join(wsRoot, 'top.sv');
    fs.writeFileSync(wsTop, [
        '`define REAL_MAC 42',
        'module top;',
        '    `include "escaped_secret.svh"',
        '    // `REAL_MAC inside line comment must not match',
        '    localparam string S = "`REAL_MAC inside string";',
        '    int v = `REAL_MAC;',
        'endmodule'
    ].join('\n'), 'utf8');

    const standaloneFile = path.join(outsideDir, 'standalone.sv');
    fs.writeFileSync(standaloneFile, 'module standalone; endmodule\n', 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(wsRoot)}];

    // 1. Standalone file outside workspace scopes include resolver strictly to its own dirname & respects maxFiles
    const standaloneOpts = harness.workspaceFeatures.buildIncludeResolverOptions(standaloneFile);
    assert.deepEqual(standaloneOpts.workspaceRoots, [path.resolve(outsideDir)]);
    assert.equal(standaloneOpts.followExternalSymlinks, false);
    assert.equal(standaloneOpts.maxFiles, 5000);

    // 2. Symlink / junction escape blocked by resolveIncludeEntry & WorkspaceModuleIndex
    const topDoc = harness.openDiskDocument(wsTop);
    const links = await harness.providers.documentLink[0].provideDocumentLinks(topDoc, {isCancellationRequested: false});
    assert.equal(links.length, 0, 'junction escaping workspaceRoot must be blocked');

    // 3. Macro ReferenceProvider masks comments and strings
    const macroPos = new harness.vscode.Position(5, topDoc.lineAt(5).text.indexOf('REAL_MAC') + 2);
    const macroRefs = await harness.providers.reference[0].provideReferences(
        topDoc,
        macroPos,
        {includeDeclaration: true},
        {isCancellationRequested: false}
    );
    assert.deepEqual(macroRefs.map(r => r.range.start.line), [0, 5]);

    // 4. checkCodingRules checks dirty buffer directly without calling save()
    let saveCalled = false;
    const dirtyDoc = harness.createDocumentFromText('module dirty_mod(input logic clk); endmodule\n', path.join(wsRoot, 'dirty_mod.sv'));
    dirtyDoc.isDirty = true;
    dirtyDoc.save = async () => { saveCalled = true; return true; };
    harness.vscode.window.activeTextEditor = {document: dirtyDoc};
    const codingRes = await harness.commands.get('otter-fpga.checkCodingRules')();
    assert.equal(saveCalled, false);
    assert.ok(codingRes.namingCount > 0);
    assert.ok(harness.diagCollections.get('otter-coding-rules').get(dirtyDoc.uri).length > 0);
});

test('Hover 体验优化：单条精确截断、紧凑空格与位宽冒号、注释抽离下方、多行截断与摘要', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-hover-compact-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-hover-compact-'}));

    const defsSvh = path.join(tmpRoot, 'math_defs.svh');
    fs.writeFileSync(defsSvh, [
        '`define LONG_MACRO(a, b) \\',
        '    ((a) + \\',
        '     (b) + \\',
        '     (a * 2) + \\',
        '     (b * 3)) // 多行宏注释',
        'function automatic logic [15:0] scale_q4(',
        '    input  logic [15:0]   value,',
        '    input  integer        shift',
        '); // 定点缩放函数',
        '    logic [15:0] tmp;',
        '    tmp = value << shift;',
        '    return tmp;',
        'endfunction'
    ].join('\n'), 'utf8');

    const pkgSv = path.join(tmpRoot, 'router_pkg.sv');
    fs.writeFileSync(pkgSv, [
        'package router_pkg;',
        '    localparam integer P_MAX_CH = 8;',
        '    typedef enum logic [1:0] {',
        '        ST_IDLE = 2\'d0, // 空闲态',
        '        ST_RUN  = 2\'d1  // 运行态',
        '    } router_state_e;',
        '    typedef struct packed {',
        '        logic        f0;',
        '        logic [7:0]  f1;',
        '        logic [7:0]  f2;',
        '        logic [7:0]  f3;',
        '        logic [7:0]  f4;',
        '        logic [7:0]  f5;',
        '    } wide_pkt_t;',
        '    function automatic int helper_fn(input int x);',
        '        return x + 1;',
        '    endfunction',
        'endpackage'
    ].join('\n'), 'utf8');

    const ifSv = path.join(tmpRoot, 'mem_bus_if.sv');
    fs.writeFileSync(ifSv, [
        'interface mem_bus_if (input logic i_clk);',
        '    logic        req;',
        '    logic [31:0] addr;',
        '    modport master (output req, output addr);',
        '    modport slave  (input  req, input  addr);',
        'endinterface'
    ].join('\n'), 'utf8');

    const routerSv = path.join(tmpRoot, 'mem_router.sv');
    const routerLines = [
        'module mem_router #(',
        '    parameter integer                       P_IN_AW     =   32          ,// 上游输入字节地址位宽',
        '    parameter integer                       P_MAP_AW    =   24          ,// 映射后地址位宽',
        '    parameter integer                       P_RAM_NUM   =   4           ,// RAM分区数量',
        '    parameter logic [P_IN_AW-1         :0]  P_REG_BASE  =   32\'h4000_0000,// 寄存器基址',
        '    parameter logic [P_IN_AW-1         :0]  P_REG_SIZE  =   32\'h0001_0000,// 寄存器空间大小',
        '    parameter logic [P_RAM_NUM*P_MAP_AW-1:0] P_RAM_BASE = {',
        '        24\'h00_0000,',
        '        24\'h10_0000,',
        '        24\'h20_0000,',
        '        24\'h30_0000,',
        '        24\'h40_0000',
        '    }                                                                   // RAM基址表',
        ') (',
        '    input  logic                            i_clk                       ,// 时钟',
        '    input        [P_IN_AW-1            :0]  i_ram_addr                  ,// 输入字节地址',
        '    output logic [P_MAP_AW-1           :0]  o_ram_addr                   // 输出映射地址',
        ');',
        '    `include "math_defs.svh"',
        '    import router_pkg::*;',
        '    localparam string P_BANNER = "keep   multiple   spaces"; // 字符串保留空格',
        '    localparam [31:0] P_FONT_ROM [0:3] = \'{',
        '        32\'h0000_0001,',
        '        32\'h0000_0002,',
        '        32\'h0000_0003,',
        '        32\'h0000_0004',
        '    }; // 字库表',
        '    wide_pkt_t r_pkt;',
        '    router_state_e r_st = ST_RUN;',
        '    logic [P_IN_AW-1:0] w_addr;',
        '    assign w_addr = i_ram_addr + P_REG_BASE + P_RAM_BASE[P_MAP_AW-1:0] + P_FONT_ROM[0];',
        '    assign o_ram_addr = scale_q4(w_addr[15:0], 2) + `LONG_MACRO(1, 2);',
        '    wire string w_banner = P_BANNER;',
        'endmodule'
    ];
    fs.writeFileSync(routerSv, routerLines.join('\n'), 'utf8');

    const topSv = path.join(tmpRoot, 'top_caller.sv');
    const topLines = [
        'module top_caller(input logic i_clk, mem_bus_if.master m_bus);',
        '    import router_pkg::*;',
        '    logic [31:0] w_in;',
        '    logic [23:0] w_out;',
        '    mem_router #(.P_IN_AW(32)) u_router (',
        '        .i_clk(i_clk),',
        '        .i_ram_addr(w_in),',
        '        .o_ram_addr(w_out)',
        '    );',
        'endmodule'
    ];
    fs.writeFileSync(topSv, topLines.join('\n'), 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];

    const routerDoc = harness.openDiskDocument(routerSv);
    const topDoc = harness.openDiskDocument(topSv);
    const extractCodeBlock = md => {
        const m = /```[\w-]*\n([\s\S]*?)\n```/.exec(md);
        return m ? m[1] : '';
    };
    const hoverAt = async (doc, lineIdx, token) => {
        const col = doc.lineAt(lineIdx).text.indexOf(token) + 2;
        return harness.providers.hover[0].provideHover(doc, new harness.vscode.Position(lineIdx, col));
    };

    // 1. Exact screenshot repro: P_IN_AW must NOT pull P_MAP_AW / P_RAM_BASE / alignment spaces
    const useLine = routerLines.findIndex(l => l.includes('logic [P_IN_AW-1:0] w_addr'));
    const pInAwHover = await hoverAt(routerDoc, useLine, 'P_IN_AW');
    assert.ok(pInAwHover);
    const pInAwMd = pInAwHover.contents[0].value;
    const pInAwCode = extractCodeBlock(pInAwMd);
    assert.equal(pInAwCode, 'parameter integer P_IN_AW = 32');
    assert.match(pInAwMd, /^\*parameter\* · Line 2/m);
    assert.match(pInAwMd, /上游输入字节地址位宽/);
    assert.doesNotMatch(pInAwMd, /P_MAP_AW|P_RAM_NUM|P_REG_BASE|P_RAM_BASE|\/\//);
    assert.doesNotMatch(pInAwCode, /  +/);

    // Also test P_REG_BASE bit-width colon tightening: [P_IN_AW-1         :0] -> [P_IN_AW-1:0]
    const assignLine = routerLines.findIndex(l => l.includes('assign w_addr'));
    const regBaseHover = await hoverAt(routerDoc, assignLine, 'P_REG_BASE');
    assert.equal(extractCodeBlock(regBaseHover.contents[0].value), "parameter logic [P_IN_AW-1:0] P_REG_BASE = 32'h4000_0000");
    assert.match(regBaseHover.contents[0].value, /寄存器基址/);

    // 2. Multiline P_RAM_BASE = { ... } truncated to <= 5 lines & extracts trailing comment
    const ramBaseHover = await hoverAt(routerDoc, assignLine, 'P_RAM_BASE');
    assert.ok(ramBaseHover);
    const ramBaseMd = ramBaseHover.contents[0].value;
    const ramBaseCode = extractCodeBlock(ramBaseMd);
    const ramBaseCodeLines = ramBaseCode.split('\n');
    assert.ok(ramBaseCodeLines.length <= 5, `P_RAM_BASE must be <= 5 lines, got ${ramBaseCodeLines.length}:\n${ramBaseCode}`);
    assert.match(ramBaseCode, /^parameter logic \[P_RAM_NUM\*P_MAP_AW-1:0\] P_RAM_BASE = \{/);
    assert.match(ramBaseCode, /\.\.\./);
    assert.match(ramBaseCode, /\}/);
    assert.match(ramBaseMd, /RAM基址表/);
    assert.doesNotMatch(ramBaseMd, /i_clk|i_ram_addr/);

    // Multiline P_FONT_ROM = '{ ... } truncated to <= 5 lines & extracts trailing comment
    const fontRomHover = await hoverAt(routerDoc, assignLine, 'P_FONT_ROM');
    const fontRomCode = extractCodeBlock(fontRomHover.contents[0].value);
    assert.ok(fontRomCode.split('\n').length <= 5);
    assert.match(fontRomCode, /P_FONT_ROM \[0:3\] = '\{/);
    assert.match(fontRomHover.contents[0].value, /字库表/);

    // 3. Port i_ram_addr: single compact port, tightened [P_IN_AW-1:0], comment below, no next port
    const ramAddrHover = await hoverAt(routerDoc, assignLine, 'i_ram_addr');
    assert.ok(ramAddrHover);
    const ramAddrMd = ramAddrHover.contents[0].value;
    assert.equal(extractCodeBlock(ramAddrMd), 'input [P_IN_AW-1:0] i_ram_addr');
    assert.match(ramAddrMd, /输入字节地址/);
    assert.doesNotMatch(ramAddrMd, /o_ram_addr|i_clk|\/\//);

    // Last port o_ram_addr before `);` on next line: must not include `);`
    const outAssignLine = routerLines.findIndex(l => l.includes('assign o_ram_addr'));
    const oRamAddrHover = await hoverAt(routerDoc, outAssignLine, 'o_ram_addr');
    assert.equal(extractCodeBlock(oRamAddrHover.contents[0].value), 'output logic [P_MAP_AW-1:0] o_ram_addr');
    assert.match(oRamAddrHover.contents[0].value, /输出映射地址/);

    // String literal preserves multiple internal spaces
    const bannerLine = routerLines.findIndex(l => l.includes('w_banner = P_BANNER'));
    const bannerHover = await hoverAt(routerDoc, bannerLine, 'P_BANNER');
    assert.equal(extractCodeBlock(bannerHover.contents[0].value), 'localparam string P_BANNER = "keep   multiple   spaces"');
    assert.match(bannerHover.contents[0].value, /字符串保留空格/);

    // 4. .svh function signature only (no function body), `define <= 4 lines, typedef <= 6 lines, last enum member
    const scaleHover = await hoverAt(routerDoc, outAssignLine, 'scale_q4');
    const scaleCode = extractCodeBlock(scaleHover.contents[0].value);
    assert.match(scaleCode, /^function automatic logic \[15:0\] scale_q4\(/);
    assert.doesNotMatch(scaleCode, /return tmp|endfunction|value << shift/);
    assert.ok(scaleCode.split('\n').length <= 6);
    assert.match(scaleHover.contents[0].value, /定点缩放函数/);

    const macroHover = await hoverAt(routerDoc, outAssignLine, 'LONG_MACRO');
    const macroCode = extractCodeBlock(macroHover.contents[0].value);
    assert.ok(macroCode.split('\n').length <= 4);
    assert.match(macroCode, /\.\.\./);
    assert.match(macroHover.contents[0].value, /多行宏注释/);

    const structLine = routerLines.findIndex(l => l.includes('wide_pkt_t r_pkt'));
    const structHover = await hoverAt(routerDoc, structLine, 'wide_pkt_t');
    const structCode = extractCodeBlock(structHover.contents[0].value);
    assert.ok(structCode.split('\n').length <= 6);
    assert.match(structCode, /\} wide_pkt_t$/);

    const enumLine = routerLines.findIndex(l => l.includes('ST_RUN'));
    const enumHover = await hoverAt(routerDoc, enumLine, 'ST_RUN');
    assert.equal(extractCodeBlock(enumHover.contents[0].value), "ST_RUN = 2'd1");
    assert.match(enumHover.contents[0].value, /运行态/);
    assert.doesNotMatch(enumHover.contents[0].value, /router_state_e/);

    // 5. module / package / interface compact summary <= 6 lines
    const modInstLine = topLines.findIndex(l => l.includes('mem_router #'));
    const modHover = await hoverAt(topDoc, modInstLine, 'mem_router');
    const modMd = modHover.contents[0].value;
    const modCode = extractCodeBlock(modMd);
    assert.ok(modCode.split('\n').length <= 6);
    assert.match(modCode, /^module mem_router/);
    assert.match(modMd, /6 params · 3 ports/);
    assert.doesNotMatch(modMd, /P_REG_SIZE|24'h40_0000/);

    const pkgUseLine = topLines.findIndex(l => l.includes('import router_pkg'));
    const pkgHover = await hoverAt(topDoc, pkgUseLine, 'router_pkg');
    const pkgMd = pkgHover.contents[0].value;
    const pkgCode = extractCodeBlock(pkgMd);
    assert.ok(pkgCode.split('\n').length <= 6);
    assert.equal(pkgCode, 'package router_pkg;');
    assert.match(pkgMd, /1 param · 2 typedefs · 1 function/);

    const ifUseLine = 0;
    const ifHover = await hoverAt(topDoc, ifUseLine, 'mem_bus_if');
    const ifMd = ifHover.contents[0].value;
    const ifCode = extractCodeBlock(ifMd);
    assert.ok(ifCode.split('\n').length <= 6);
    assert.match(ifCode, /interface mem_bus_if \(input logic i_clk\);/);
    assert.match(ifMd, /modports: `master`, `slave`/);

    const mpHover = await hoverAt(topDoc, ifUseLine, 'master');
    const mpCode = extractCodeBlock(mpHover.contents[0].value);
    assert.equal(mpCode, 'modport master (output req, output addr)');

    // 6. Local fallback Hover in extension.js reuses compact formatting & comment extraction
    const fallbackRange = routerDoc.getWordRangeAtPosition(
        new harness.vscode.Position(useLine, routerDoc.lineAt(useLine).text.indexOf('P_IN_AW') + 2),
        /[\w`$]+/
    );
    const fallbackLoc = harness.extension.__test.findDecl(
        routerDoc,
        new harness.vscode.Position(useLine, routerDoc.lineAt(useLine).text.indexOf('P_IN_AW') + 2)
    );
    const fallbackHover = harness.workspaceFeatures.buildLocalFallbackHover(
        routerDoc,
        new harness.vscode.Position(useLine, routerDoc.lineAt(useLine).text.indexOf('P_IN_AW') + 2),
        fallbackLoc,
        fallbackRange
    );
    assert.ok(fallbackHover);
    assert.equal(extractCodeBlock(fallbackHover.contents[0].value), 'parameter integer P_IN_AW = 32');
    assert.match(fallbackHover.contents[0].value, /上游输入字节地址位宽/);
});

test('Hover 性能优化：单文档解析缓存避免重复 parseRtlDocument、本地端口不阻塞于索引构建并显示 input/output/inout 标签', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-hover-perf-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-hover-perf-'}));

    const childSv = path.join(tmpRoot, 'child_blk.sv');
    fs.writeFileSync(childSv, 'module child_blk(input logic i_clk, output logic o_ack); assign o_ack = i_clk; endmodule\n', 'utf8');

    const topLines = [
        'module top_fast #(',
        '    parameter int P_DW = 16',
        ') (',
        '    input  logic            i_clk,',
        '    output logic [P_DW-1:0] o_data, // 输出数据',
        '    inout  wire             io_sda',
        ');',
        '    logic [P_DW-1:0] w_pipe;',
        '    logic            w_ack;',
        '    assign w_pipe = o_data;',
        '    assign o_data = {P_DW{i_clk}};',
        '    assign io_sda = w_ack ? 1\'bz : 1\'b0;',
        '    child_blk u_child(.i_clk(i_clk), .o_ack(w_ack));',
        'endmodule'
    ];
    const topSv = path.join(tmpRoot, 'top_fast.sv');
    fs.writeFileSync(topSv, topLines.join('\n'), 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];
    harness.workspaceFeatures.clearDocumentParseCache();

    const rtlParser = require('../../src/core/rtl/rtl-parser');
    const origParse = rtlParser.parseRtlDocument;
    let parseCount = 0;
    rtlParser.parseRtlDocument = (...args) => {
        parseCount++;
        return origParse(...args);
    };
    t.after(() => { rtlParser.parseRtlDocument = origParse; });

    // Gate workspace indexing behind a promise to simulate a huge 1000-file workspace scan
    let releaseFindFiles;
    let findFilesCalled = false;
    const findFilesGate = new Promise(resolve => { releaseFindFiles = resolve; });
    const origFindFiles = harness.vscode.workspace.findFiles;
    harness.vscode.workspace.findFiles = async (...args) => {
        findFilesCalled = true;
        await findFilesGate;
        return origFindFiles(...args);
    };

    const doc = harness.createDocumentFromText(topLines.join('\n'), topSv);
    doc.version = 1;

    const hoverWithTimeout = async (targetDoc, lineIdx, token) => {
        const col = targetDoc.lineAt(lineIdx).text.indexOf(token) + 1;
        return Promise.race([
            harness.providers.hover[0].provideHover(targetDoc, new harness.vscode.Position(lineIdx, col)),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`hover timed out waiting for index on ${token}`)), 150))
        ]);
    };

    // 1. Local input/output/inout ports & local signal resolve immediately (<150ms, actually <5ms) without awaiting blocked index
    const iClkHover = await hoverWithTimeout(doc, 10, 'i_clk');
    assert.ok(iClkHover);
    assert.match(iClkHover.contents[0].value, /^\*input\* · Line 4/m);
    assert.match(iClkHover.contents[0].value, /input logic i_clk/);
    assert.equal(parseCount, 1, 'provideWorkspaceHover + resolveSymbolTarget + findDecl must parse document only ONCE');

    // Second hover on unchanged (uri, version=1) reuses LRU parse cache (parseCount stays 1!)
    const oDataHover = await hoverWithTimeout(doc, 10, 'o_data');
    assert.ok(oDataHover);
    assert.match(oDataHover.contents[0].value, /^\*output\* · Line 5/m);
    assert.match(oDataHover.contents[0].value, /output logic \[P_DW-1:0\] o_data/);
    assert.match(oDataHover.contents[0].value, /输出数据/);
    assert.equal(parseCount, 1, 'cached document version must avoid re-parsing on subsequent hovers');

    const ioSdaHover = await hoverWithTimeout(doc, 11, 'io_sda');
    assert.ok(ioSdaHover);
    assert.match(ioSdaHover.contents[0].value, /^\*inout\* · Line 6/m);
    assert.match(ioSdaHover.contents[0].value, /inout wire io_sda/);

    const wPipeHover = await hoverWithTimeout(doc, 9, 'w_pipe');
    assert.ok(wPipeHover);
    assert.match(wPipeHover.contents[0].value, /^\*local\* · Line 8/m);
    assert.equal(parseCount, 1);

    // buildLocalFallbackHover also labels output port cleanly
    const oDataPos = new harness.vscode.Position(10, doc.lineAt(10).text.indexOf('o_data') + 1);
    const fallbackLoc = harness.extension.__test.findDecl(doc, oDataPos);
    const fallbackHover = harness.workspaceFeatures.buildLocalFallbackHover(doc, oDataPos, fallbackLoc);
    assert.match(fallbackHover.contents[0].value, /^\*output\* · Line 5/m);
    assert.equal(parseCount, 1);

    // Bumping document.version invalidates cache cleanly
    const v2Text = topLines.join('\n').replace('P_DW = 16', 'P_DW = 32');
    const docV2 = harness.createDocumentFromText(v2Text, topSv);
    docV2.version = 2;
    const pDwHover = await hoverWithTimeout(docV2, 7, 'P_DW');
    assert.match(pDwHover.contents[0].value, /P_DW = 32/);
    assert.equal(parseCount, 2);

    // Mock doc without `.version` caches identical text and re-parses when text changes
    const noVerDoc1 = harness.createDocumentFromText(v2Text, path.join(tmpRoot, 'no_ver.sv'));
    await hoverWithTimeout(noVerDoc1, 10, 'i_clk');
    assert.equal(parseCount, 3);
    await hoverWithTimeout(noVerDoc1, 10, 'o_data');
    assert.equal(parseCount, 3);
    const noVerDoc2 = harness.createDocumentFromText(v2Text + '\n// edited\n', path.join(tmpRoot, 'no_ver.sv'));
    await hoverWithTimeout(noVerDoc2, 10, 'i_clk');
    assert.equal(parseCount, 4);

    // Unblock index and verify cross-file module instantiation hover still resolves accurately
    const childHoverPromise = harness.providers.hover[0].provideHover(
        docV2,
        new harness.vscode.Position(12, docV2.lineAt(12).text.indexOf('child_blk') + 2)
    );
    for (let i = 0; i < 10 && !findFilesCalled; i++) await new Promise(r => setImmediate(r));
    releaseFindFiles();
    const childHover = await childHoverPromise;
    assert.ok(childHover);
    assert.match(childHover.contents[0].value, /module child_blk/);
});

test('hover 区分函数内部局部变量与模块端口、屏蔽多行注释伪端口并按 URI scheme/query 隔离解析缓存', async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-hover-fixes-'));
    t.after(() => removeOwnedDirectory(tmpRoot, os.tmpdir(), {prefix: 'otter-hover-fixes-'}));

    const rtlSv = path.join(tmpRoot, 'dut_top.sv');
    const codeLines = [
        'module dut_top(',
        '    input  logic i_clk,',
        '    output logic o_data',
        ');',
        '    /* multi-line comment',
        '       output */ logic r_comment_local;',
        '    function automatic logic calc(input logic o_data);',
        '        logic i_clk;',
        '        i_clk = o_data;',
        '        return i_clk;',
        '    endfunction',
        '    always_comb begin',
        '        r_comment_local = i_clk;',
        '        o_data = calc(r_comment_local);',
        '    end',
        'endmodule'
    ];
    fs.writeFileSync(rtlSv, codeLines.join('\n'), 'utf8');

    const harness = createVscodeHarness();
    t.after(() => harness.dispose());
    harness.vscode.workspace.workspaceFolders = [{uri: harness.makeUri(tmpRoot)}];
    harness.workspaceFeatures.clearDocumentParseCache();

    const rtlParser = require('../../src/core/rtl/rtl-parser');
    const origParse = rtlParser.parseRtlDocument;
    let parseCount = 0;
    rtlParser.parseRtlDocument = (...args) => {
        parseCount++;
        return origParse(...args);
    };
    t.after(() => { rtlParser.parseRtlDocument = origParse; });

    const doc = harness.createDocumentFromText(codeLines.join('\n'), rtlSv);
    doc.version = 1;

    // Function local & arg sharing module port names must NOT be labeled input/output
    const fnLocalPos = new harness.vscode.Position(8, codeLines[8].indexOf('i_clk') + 1);
    const fnLocalHover = await harness.providers.hover[0].provideHover(doc, fnLocalPos);
    assert.ok(fnLocalHover);
    assert.match(fnLocalHover.contents[0].value, /^\*local\* · Line 8/m);
    assert.equal(parseCount, 1);

    const fnArgPos = new harness.vscode.Position(8, codeLines[8].indexOf('o_data') + 1);
    const fnArgHover = await harness.providers.hover[0].provideHover(doc, fnArgPos);
    assert.ok(fnArgHover);
    assert.match(fnArgHover.contents[0].value, /^\*local\* · Line 7/m);

    // Module output on top-level line 13 still shows output
    const modPortHover = await harness.providers.hover[0].provideHover(
        doc,
        new harness.vscode.Position(13, codeLines[13].indexOf('o_data') + 1)
    );
    assert.ok(modPortHover);
    assert.match(modPortHover.contents[0].value, /^\*output\* · Line 3/m);

    // Multiline /* ... output */ before local declaration must label as local, not output
    const commentLocalHover = await harness.providers.hover[0].provideHover(
        doc,
        new harness.vscode.Position(12, codeLines[12].indexOf('r_comment_local') + 1)
    );
    assert.ok(commentLocalHover);
    assert.match(commentLocalHover.contents[0].value, /^\*local\* · Line 6/m);
    assert.equal(parseCount, 1);

    // git: URI with same fsPath & version=1 must not collide with file: cache entry
    const gitLines = [...codeLines];
    gitLines[1] = '    input  logic i_clk_git_diff,';
    const gitDoc = harness.createDocumentFromText(gitLines.join('\n'), rtlSv);
    gitDoc.version = 1;
    gitDoc.uri = {
        scheme: 'git',
        fsPath: rtlSv,
        path: rtlSv.replace(/\\/g, '/'),
        query: JSON.stringify({path: rtlSv, ref: 'HEAD'}),
        toString() { return `git:///${rtlSv.replace(/\\/g, '/')}?ref=HEAD`; }
    };
    const gitHover = await harness.providers.hover[0].provideHover(
        gitDoc,
        new harness.vscode.Position(1, gitLines[1].indexOf('i_clk_git_diff') + 2)
    );
    assert.ok(gitHover);
    assert.match(gitHover.contents[0].value, /^\*input\* · Line 2/m);
    assert.equal(parseCount, 2);

    // Re-hovering gitDoc hits gitDoc's own cache entry, and re-hovering doc hits file:'s cache entry
    await harness.providers.hover[0].provideHover(gitDoc, new harness.vscode.Position(1, gitLines[1].indexOf('i_clk_git_diff') + 2));
    await harness.providers.hover[0].provideHover(doc, fnLocalPos);
    assert.equal(parseCount, 2);
});

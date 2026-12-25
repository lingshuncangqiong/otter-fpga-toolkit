'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

class Position {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}

class Range {
    constructor(start, end) {
        this.start = start;
        this.end = end;
    }

    contains(position) {
        const afterStart = position.line > this.start.line
            || (position.line === this.start.line && position.character >= this.start.character);
        const beforeEnd = position.line < this.end.line
            || (position.line === this.end.line && position.character <= this.end.character);
        return afterStart && beforeEnd;
    }
}

class Location {
    constructor(uri, rangeOrPosition) {
        this.uri = uri;
        this.range = rangeOrPosition;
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

const registeredCommands = new Map();
const revealedElements = [];
const registeredProviders = {
    definition: 0,
    documentLink: 0,
    documentSymbol: 0,
    reference: 0,
    inlayHints: 0
};

const vscodeMock = {
    commands: {
        registerCommand(id, handler) {
            registeredCommands.set(id, handler);
            return {dispose() { registeredCommands.delete(id); }};
        }
    },
    Uri: {
        file(fsPath) {
            const norm = String(fsPath || '').replace(/\\/g, '/');
            return {
                scheme: 'file',
                fsPath,
                path: norm.startsWith('/') ? norm : `/${norm}`,
                toString() { return `file:///${norm.replace(/^\/+/, '')}`; }
            };
        }
    },
    CompletionItem,
    CompletionItemKind: {
        Snippet: 14,
        Keyword: 13,
        Variable: 5,
        Function: 2,
        Method: 1,
        Constant: 20,
        EnumMember: 19,
        Struct: 21,
        Interface: 7,
        Module: 8,
        Property: 9
    },
    DocumentLink,
    DocumentSymbol,
    EventEmitter,
    Hover,
    InlayHint,
    InlayHintKind: {Type: 1},
    Location,
    MarkdownString,
    Position,
    Range,
    SymbolKind: {
        Module: 1,
        Package: 3,
        Method: 5,
        Property: 6,
        Enum: 9,
        Interface: 10,
        Function: 11,
        Variable: 12,
        Constant: 13,
        Object: 18,
        EnumMember: 21,
        Struct: 22
    },
    ThemeIcon,
    TreeItem,
    TreeItemCollapsibleState: {None: 0, Collapsed: 1},
    languages: {
        registerDefinitionProvider() { registeredProviders.definition++; return {dispose() {}}; },
        registerDocumentLinkProvider() { registeredProviders.documentLink++; return {dispose() {}}; },
        registerDocumentSymbolProvider() { registeredProviders.documentSymbol++; return {dispose() {}}; },
        registerReferenceProvider() { registeredProviders.reference++; return {dispose() {}}; },
        registerInlayHintsProvider() { registeredProviders.inlayHints++; return {dispose() {}}; }
    },
    window: {
        activeTextEditor: null,
        createTreeView(_id, options) {
            assert.equal(typeof options.treeDataProvider.getParent, 'function');
            return {
                dispose() {},
                async reveal(element, revealOptions) {
                    revealedElements.push({element, options: revealOptions});
                }
            };
        },
        showInformationMessage() {},
        onDidChangeActiveTextEditor() { return {dispose() {}}; },
        onDidChangeTextEditorSelection() { return {dispose() {}}; }
    },
    workspace: {
        getConfiguration() {
            return {
                get(key, fallback) {
                    if (key === 'enablePortDirectionHints') return true;
                    return fallback;
                }
            };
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
        onDidChangeWorkspaceFolders() { return {dispose() {}}; },
        onDidChangeConfiguration() { return {dispose() {}}; },
        textDocuments: []
    }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
};

let features;
try {
    features = require('../../editors/vscode/features/workspace-features.js');
} finally {
    Module._load = originalLoad;
}

function positionAt(text, offset) {
    const before = text.slice(0, offset);
    const lines = before.split('\n');
    return new Position(lines.length - 1, lines[lines.length - 1].length);
}

function offsetAt(text, position) {
    const lines = text.split('\n');
    let offset = 0;
    for (let line = 0; line < position.line; line++) offset += lines[line].length + 1;
    return offset + position.character;
}

function createDocument(text, path = 'C:/rtl/top.sv') {
    const uri = {fsPath: path, path, toString() { return `file:///${path}`; }};
    const lines = text.split('\n');
    return {
        languageId: 'systemverilog',
        uri,
        getText(range) {
            if (!range) return text;
            return text.slice(offsetAt(text, range.start), offsetAt(text, range.end));
        },
        getWordRangeAtPosition(position) {
            const offset = offsetAt(text, position);
            let start = offset;
            let end = offset;
            while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--;
            while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end++;
            return new Range(positionAt(text, start), positionAt(text, end));
        },
        lineAt(line) { return {text: lines[line] || ''}; },
        offsetAt(position) { return offsetAt(text, position); },
        positionAt(offset) { return positionAt(text, offset); }
    };
}

const TOP_SOURCE = `
module top;
    child U0 (
        .i_clk (clk),
        .i_rst (~locked),
        .o_data(data)
    );
endmodule
`;

function createIndex() {
    const childUri = {fsPath: 'C:/rtl/child.sv', path: 'C:/rtl/child.sv', toString() { return 'file:///C:/rtl/child.sv'; }};
    const child = {
        name: 'child',
        uri: childUri,
        namePosition: new Position(0, 7),
        ports: [
            {name: 'i_clk', direction: 'input', position: new Position(1, 10)},
            {name: 'i_rst', direction: 'input', position: new Position(2, 10)},
            {name: 'o_data', direction: 'output', position: new Position(3, 11)}
        ],
        instances: []
    };
    const topUri = {fsPath: 'C:/rtl/top.sv', path: 'C:/rtl/top.sv', toString() { return 'file:///C:/rtl/top.sv'; }};
    const top = {
        name: 'top',
        uri: topUri,
        namePosition: new Position(0, 7),
        ports: [],
        instances: [{typeName: 'child', instanceName: 'U0'}]
    };
    const index = {definitions: [child, top], byName: new Map([['child', [child]], ['top', [top]]])};
    return {child, index, top};
}

test('Inlay Hints 在 named connection 括号内显示 input/output', async () => {
    const document = createDocument(TOP_SOURCE);
    const {index} = createIndex();
    const provider = new features.PortDirectionInlayProvider({async get() { return index; }});
    const hints = await provider.provideInlayHints(
        document,
        new Range(new Position(0, 0), new Position(99, 0)),
        {isCancellationRequested: false}
    );
    assert.deepEqual(hints.map(hint => hint.label), ['input\u00a0', 'input\u00a0', 'output']);
    assert.ok(hints.every(hint => hint.label.length === 6));
    assert.ok(hints.every(hint => hint.paddingRight));
    assert.match(hints[1].tooltip, /child\.i_rst/);
    const firstConnection = TOP_SOURCE.indexOf('(', TOP_SOURCE.indexOf('.i_clk')) + 1;
    assert.deepEqual(hints[0].position, positionAt(TOP_SOURCE, firstConnection));
    provider.dispose();
});

test('参数和端口 Inlay Hints 使用相同宽度并保持上下对称', async () => {
    const source = `
module top;
    child #(
        .P_WIDTH (8),
        .P_MODE  ("FAST")
    ) U0 (
        .i_clk (clk),
        .o_data(data)
    );
endmodule
`;
    const document = createDocument(source);
    const {child, index} = createIndex();
    child.ports = [
        {name: 'i_clk', direction: 'input'},
        {name: 'o_data', direction: 'output'}
    ];
    const provider = new features.PortDirectionInlayProvider({async get() { return index; }});
    const hints = await provider.provideInlayHints(
        document,
        new Range(new Position(0, 0), new Position(99, 0)),
        {isCancellationRequested: false}
    );
    assert.deepEqual(
        hints.map(hint => hint.label),
        ['param\u00a0', 'param\u00a0', 'input\u00a0', 'output']
    );
    assert.ok(hints.every(hint => hint.label.length === 6));
    assert.match(hints[0].tooltip, /parameter/);
    provider.dispose();
});

test('多行 inout 连接在后续内容行重复方向以保持对齐', async () => {
    const source = `
module top;
    wrapper U0 (
        .sensor_gpio_tri_io ({io_sensor_pwdn,
                              io_sensor_rst_n})
    );
endmodule
`;
    const document = createDocument(source);
    const definition = {
        name: 'wrapper',
        uri: {fsPath: 'C:/rtl/wrapper.bd'},
        ports: [{name: 'sensor_gpio_tri_io', direction: 'inout'}],
        instances: []
    };
    const index = {definitions: [definition], byName: new Map([['wrapper', [definition]]])};
    const provider = new features.PortDirectionInlayProvider({async get() { return index; }});
    const hints = await provider.provideInlayHints(
        document,
        new Range(new Position(0, 0), new Position(99, 0)),
        {isCancellationRequested: false}
    );
    assert.deepEqual(hints.map(hint => hint.label), ['inout\u00a0', 'inout\u00a0']);
    assert.deepEqual(
        hints[1].position,
        positionAt(source, source.indexOf('io_sensor_rst_n'))
    );
    assert.ok(hints.every(hint => hint.paddingRight));
    assert.match(hints[1].tooltip, /多行连接续行/);
    provider.dispose();
});

test('F12 能从 import 的 package 参数跳到声明', async () => {
    const source = `
module XCZU7EV_TOP;
    import cfg_map_pkg::*;
    wire [P_RAM_NUM-1:0] w_tbl_ram_en;
endmodule
`;
    const document = createDocument(source, 'C:/rtl/XCZU7EV_TOP.sv');
    const packageUri = {fsPath: 'C:/rtl/cfg_map_pkg.sv', path: 'C:/rtl/cfg_map_pkg.sv', toString() { return 'file:///C:/rtl/cfg_map_pkg.sv'; }};
    const index = {
        definitions: [],
        byName: new Map(),
        packagesByName: new Map([['cfg_map_pkg', [{
            name: 'cfg_map_pkg',
            uri: packageUri,
            namePosition: new Position(0, 8),
            parameters: [{name: 'P_RAM_NUM', namePosition: new Position(2, 20)}]
        }]]]),
        parametersByName: new Map([['P_RAM_NUM', [{
            packageName: 'cfg_map_pkg',
            uri: packageUri,
            namePosition: new Position(2, 20)
        }]]])
    };
    const result = await features.provideWorkspaceDefinition(
        document,
        positionAt(source, source.indexOf('P_RAM_NUM-1') + 2),
        {async get() { return index; }},
        () => null
    );
    assert.equal(result.length, 1);
    assert.equal(result[0].uri, packageUri);
    assert.equal(result[0].range.line, 2);
    assert.equal(result[0].range.character, 20);
});

test('lint 把 import 的 package 文件按路径亲和放进 compilation unit', () => {
    const structure = {
        imports: [{packageName: 'cfg_map_pkg', symbol: '*'}]
    };
    const near = {fsPath: 'C:/rtl/cfg_map/cfg_map_pkg.sv', path: 'C:/rtl/cfg_map/cfg_map_pkg.sv'};
    const far = {fsPath: 'C:/other/cfg_map_pkg.sv', path: 'C:/other/cfg_map_pkg.sv'};
    const index = {
        packagesByName: new Map([['cfg_map_pkg', [
            {name: 'cfg_map_pkg', uri: far, namePosition: new Position(0, 8), parameters: []},
            {name: 'cfg_map_pkg', uri: near, namePosition: new Position(0, 8), parameters: []}
        ]]])
    };
    assert.deepEqual(
        features.importedPackageFiles(structure, index, {fsPath: 'C:/rtl/XCZU7EV_TOP.sv'}),
        [near.fsPath]
    );
});

test('F12 对 pkg::name 跳到对应 package 参数', async () => {
    const source = 'wire [cfg_map_pkg::P_MAP_AW-1:0] w_addr;\n';
    const document = createDocument(source, 'C:/rtl/top.sv');
    const packageUri = {fsPath: 'C:/rtl/cfg_map_pkg.sv', toString() { return 'file:///C:/rtl/cfg_map_pkg.sv'; }};
    const index = {
        definitions: [],
        byName: new Map(),
        packagesByName: new Map([['cfg_map_pkg', [{
            name: 'cfg_map_pkg',
            uri: packageUri,
            namePosition: new Position(0, 8),
            parameters: [{name: 'P_MAP_AW', namePosition: new Position(1, 4)}]
        }]]]),
        parametersByName: new Map()
    };
    const result = await features.provideWorkspaceDefinition(
        document,
        positionAt(source, source.indexOf('P_MAP_AW') + 2),
        {async get() { return index; }},
        () => null
    );
    assert.equal(result.length, 1);
    assert.equal(result[0].uri, packageUri);
    assert.equal(result[0].range.line, 1);
    assert.equal(result[0].range.character, 4);
});

test('F12 在模块类型和实例名上都返回子模块定义', async () => {
    const document = createDocument(TOP_SOURCE);
    const {child, index} = createIndex();
    for (const needle of ['child', 'U0']) {
        const offset = TOP_SOURCE.indexOf(needle) + 1;
        const result = await features.provideWorkspaceDefinition(
            document,
            positionAt(TOP_SOURCE, offset),
            {async get() { return index; }},
            () => null
        );
        assert.equal(result.length, 1);
        assert.equal(result[0].uri, child.uri);
    }
});

test('层次树只显示当前编辑器所在 module 并展开实例', async () => {
    const {index} = createIndex();
    const document = createDocument(TOP_SOURCE);
    vscodeMock.window.activeTextEditor = {
        document,
        selection: {active: positionAt(TOP_SOURCE, TOP_SOURCE.indexOf('module top') + 10)}
    };
    const provider = new features.ModuleHierarchyProvider({async get() { return index; }});
    const roots = await provider.getChildren();
    assert.deepEqual(roots.map(item => item.definition.name), ['top']);
    assert.equal(provider.getParent(roots[0]), undefined);
    const children = await provider.getChildren(roots[0]);
    assert.equal(children.length, 1);
    assert.equal(children[0].instance.instanceName, 'U0');
    assert.equal(provider.getParent(children[0]), roots[0]);
    const treeItem = provider.getTreeItem(children[0]);
    assert.equal(treeItem.label, 'U0 : child');
    assert.equal(treeItem.command.command, 'vscode.open');
    provider.dispose();
    vscodeMock.window.activeTextEditor = null;
});

test('同一文件包含多个 module 时按光标位置选择当前根节点', async () => {
    const source = 'module first; endmodule\nmodule second; endmodule\n';
    const document = createDocument(source);
    vscodeMock.window.activeTextEditor = {
        document,
        selection: {active: positionAt(source, source.indexOf('second') + 2)}
    };
    const emptyIndex = {definitions: [], byName: new Map()};
    const provider = new features.ModuleHierarchyProvider({async get() { return emptyIndex; }});
    const roots = await provider.getChildren();
    assert.deepEqual(roots.map(item => item.definition.name), ['second']);
    provider.dispose();
    vscodeMock.window.activeTextEditor = null;
});

test('工作区索引通过 workspace.fs 读取文件并跳过超大未打开文件', async () => {
    const smallUri = {fsPath: 'C:/rtl/small.sv', path: 'C:/rtl/small.sv', toString() { return 'file:///C:/rtl/small.sv'; }};
    const largeUri = {fsPath: 'C:/rtl/large.sv', path: 'C:/rtl/large.sv', toString() { return 'file:///C:/rtl/large.sv'; }};
    const xciUri = {fsPath: 'C:/rtl/ip/clk_wiz_0.xci', path: 'C:/rtl/ip/clk_wiz_0.xci', toString() { return 'file:///C:/rtl/ip/clk_wiz_0.xci'; }};
    const smallText = Buffer.from('module small(input i_clk); endmodule', 'utf8');
    const xciText = Buffer.from(JSON.stringify({
        ip_inst: {
            xci_name: 'clk_wiz_0',
            boundary: {ports: {clk_in1: [{direction: 'in'}], clk_out1: [{direction: 'out'}]}}
        }
    }), 'utf8');
    const originalFindFiles = vscodeMock.workspace.findFiles;
    const originalFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.findFiles = async include => include.includes('xci') ? [xciUri] : [smallUri, largeUri];
    vscodeMock.workspace.fs = {
        async stat(uri) {
            if (uri === largeUri) return {size: 3 * 1024 * 1024};
            return {size: uri === xciUri ? xciText.length : smallText.length};
        },
        async readFile(uri) {
            if (uri === smallUri) return smallText;
            if (uri === xciUri) return xciText;
            assert.fail(`unexpected read: ${uri.fsPath}`);
        }
    };
    try {
        const index = await new features.WorkspaceModuleIndex().get();
        assert.equal(index.fileCount, 3);
        assert.equal(index.skippedLargeFileCount, 1);
        assert.deepEqual(index.definitions.map(item => item.name), ['clk_wiz_0', 'small']);
        assert.deepEqual(
            index.byName.get('clk_wiz_0')[0].ports.map(port => [port.name, port.direction]),
            [['clk_in1', 'input'], ['clk_out1', 'output']]
        );
    } finally {
        vscodeMock.workspace.findFiles = originalFindFiles;
        vscodeMock.workspace.fs = originalFs;
    }
});

test('索引构建期间失效后返回新的结果', async () => {
    let builds = 0;
    let releaseFirst;
    const gate = new Promise(resolve => { releaseFirst = resolve; });
    const originalFindFiles = vscodeMock.workspace.findFiles;
    const originalFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.findFiles = async include => {
        if (String(include).includes('xci')) return [];
        builds += 1;
        if (builds === 1) await gate;
        const name = builds === 1 ? 'old_mod' : 'new_mod';
        return [{
            fsPath: `C:/rtl/${name}.sv`,
            path: `C:/rtl/${name}.sv`,
            toString() { return `file:///C:/rtl/${name}.sv`; }
        }];
    };
    vscodeMock.workspace.fs = {
        async stat() { return {size: 40}; },
        async readFile(uri) {
            const name = uri.fsPath.includes('old_mod') ? 'old_mod' : 'new_mod';
            return Buffer.from(`module ${name}(input i_clk); endmodule`, 'utf8');
        }
    };
    try {
        const indexer = new features.WorkspaceModuleIndex();
        const pending = indexer.get();
        for (let i = 0; i < 10 && builds < 1; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(builds, 1);
        indexer.invalidate();
        releaseFirst();
        const index = await pending;
        assert.deepEqual(index.definitions.map(item => item.name), ['new_mod']);
    } finally {
        vscodeMock.workspace.findFiles = originalFindFiles;
        vscodeMock.workspace.fs = originalFs;
    }
});

test('工作区功能注册后右上角命令可以 reveal 当前根节点', async () => {
    const context = {subscriptions: []};
    registeredProviders.definition = 0;
    registeredProviders.documentLink = 0;
    registeredProviders.documentSymbol = 0;
    registeredProviders.reference = 0;
    registeredProviders.inlayHints = 0;
    const services = features.registerWorkspaceFeatures(context, () => null);
    assert.ok(services.moduleIndex);
    assert.ok(services.includeResolver);
    assert.ok(services.inlayProvider);
    assert.ok(services.hierarchyProvider);
    assert.ok(services.hierarchyView);
    assert.ok(services.linkProvider);
    assert.ok(services.symbolProvider);
    assert.ok(services.referenceProvider);
    assert.equal(registeredProviders.definition, 1);
    assert.equal(registeredProviders.documentLink, 1);
    assert.equal(registeredProviders.documentSymbol, 1);
    assert.equal(registeredProviders.reference, 1);
    assert.equal(registeredProviders.inlayHints, 1);
    assert.ok(registeredCommands.has('verilog-instantiate.showHierarchy'));
    assert.ok(context.subscriptions.length >= 16);
    const {index} = createIndex();
    const document = createDocument(TOP_SOURCE);
    services.moduleIndex.cache = index;
    vscodeMock.window.activeTextEditor = {
        document,
        selection: {active: positionAt(TOP_SOURCE, TOP_SOURCE.indexOf('module top') + 10)}
    };
    revealedElements.length = 0;
    await registeredCommands.get('verilog-instantiate.showHierarchy')();
    assert.equal(revealedElements.length, 1);
    assert.equal(revealedElements[0].element.definition.name, 'top');
    assert.deepEqual(revealedElements[0].options, {select: true, focus: true, expand: 1});
    vscodeMock.window.activeTextEditor = null;
    for (const disposable of context.subscriptions) {
        if (disposable && typeof disposable.dispose === 'function') disposable.dispose();
    }
});

test('同名 module 优先选择与当前文件路径最接近的定义', () => {
    const sourceUri = {fsPath: 'C:/workspace/project_b/rtl/top.sv'};
    const projectA = {name: 'child', uri: {fsPath: 'C:/workspace/project_a/rtl/child.sv'}};
    const projectB = {name: 'child', uri: {fsPath: 'C:/workspace/project_b/rtl/child.sv'}};
    assert.equal(features.selectClosestDefinition([projectA, projectB], sourceUri), projectB);
});

test('普通 RTL 定义优先于同名 XCI/BD 元数据', () => {
    const sourceUri = {fsPath: 'C:/workspace/top.sv'};
    const rtl = {name: 'clk_wiz_0', sourceKind: 'rtl', uri: {fsPath: 'C:/workspace/rtl/clk_wiz_0.v'}};
    const xci = {name: 'clk_wiz_0', sourceKind: 'xilinx-xci', uri: {fsPath: 'C:/workspace/clk_wiz_0.xci'}};
    assert.equal(features.selectClosestDefinition([xci, rtl], sourceUri), rtl);
});

test('input/output/inout 方向提示使用相同显示宽度', () => {
    const labels = ['input', 'output', 'inout'].map(features.formatDirectionHint);
    assert.deepEqual(labels, ['input\u00a0', 'output', 'inout\u00a0']);
    assert.ok(labels.every(label => label.length === 6));
    assert.equal(features.formatParameterHint(), 'param\u00a0');
});

test('enablePortDirectionHints 为 false 时不提供 Inlay Hints', async () => {
    const document = createDocument(TOP_SOURCE);
    const {index} = createIndex();
    const provider = new features.PortDirectionInlayProvider({async get() { return index; }});
    const origGetConfig = vscodeMock.workspace.getConfiguration;
    vscodeMock.workspace.getConfiguration = () => ({ get: () => false });
    try {
        const hints = await provider.provideInlayHints(
            document,
            new Range(new Position(0, 0), new Position(99, 0)),
            {isCancellationRequested: false}
        );
        assert.deepEqual(hints, []);
    } finally {
        vscodeMock.workspace.getConfiguration = origGetConfig;
        provider.dispose();
    }
});

test('DEFAULT_RTL_EXCLUDE_GLOB 默认排除 99_垃圾堆 与 99_Trash', () => {
    assert.match(features.DEFAULT_RTL_EXCLUDE_GLOB, /99_垃圾堆/);
    assert.match(features.DEFAULT_RTL_EXCLUDE_GLOB, /99_Trash/);
});

test('F12 支持 package 的 typedef/enum_member/function 与 interface/modport 跳转', async () => {
    const pkgUri = vscodeMock.Uri.file('C:/rtl/bus_pkg.sv');
    const pkgText = [
        'package bus_pkg;',
        '    typedef enum logic [1:0] { ST_IDLE, ST_WORK } state_t;',
        '    function automatic int calc_next(input int x);',
        '        return x + 1;',
        '    endfunction',
        'endpackage'
    ].join('\n');
    const ifaceUri = vscodeMock.Uri.file('C:/rtl/bus_if.sv');
    const ifaceText = [
        'interface bus_if(input logic clk);',
        '    logic valid;',
        '    modport master(output valid);',
        'endinterface'
    ].join('\n');

    const origFindFiles = vscodeMock.workspace.findFiles;
    const origFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.findFiles = async include => include.includes('xci') ? [] : [pkgUri, ifaceUri];
    vscodeMock.workspace.fs = {
        async stat() { return {size: 200}; },
        async readFile(uri) {
            if (uri.fsPath === pkgUri.fsPath) return Buffer.from(pkgText, 'utf8');
            return Buffer.from(ifaceText, 'utf8');
        }
    };

    try {
        const indexer = new features.WorkspaceModuleIndex();
        const index = await indexer.get();
        assert.ok(index.interfacesByName.has('bus_if'));
        assert.ok(index.filesByBasename.has('bus_pkg.sv'));

        const consumerText = [
            'module top(bus_if.master bus);',
            '    import bus_pkg::*;',
            '    state_t r_st = ST_WORK;',
            '    int next_val = bus_pkg::calc_next(1);',
            'endmodule'
        ].join('\n');
        const doc = createDocument(consumerText, 'C:/rtl/top.sv');

        // 1. bus_if.master -> interface & modport
        const ifaceLoc = await features.provideWorkspaceDefinition(
            doc, positionAt(consumerText, consumerText.indexOf('bus_if.master') + 2), {async get() { return index; }}, () => null
        );
        assert.equal(ifaceLoc[0].uri.fsPath, ifaceUri.fsPath);
        assert.equal(ifaceLoc[0].range.line, 0);

        const modportLoc = await features.provideWorkspaceDefinition(
            doc, positionAt(consumerText, consumerText.indexOf('master') + 2), {async get() { return index; }}, () => null
        );
        assert.equal(modportLoc[0].uri.fsPath, ifaceUri.fsPath);
        assert.equal(modportLoc[0].range.line, 2);

        // 2. import bus_pkg::*; -> typedef & enum_member
        const typedefLoc = await features.provideWorkspaceDefinition(
            doc, positionAt(consumerText, consumerText.indexOf('state_t') + 2), {async get() { return index; }}, () => null
        );
        assert.equal(typedefLoc[0].uri.fsPath, pkgUri.fsPath);
        assert.equal(typedefLoc[0].range.line, 1);

        const enumLoc = await features.provideWorkspaceDefinition(
            doc, positionAt(consumerText, consumerText.indexOf('ST_WORK') + 2), {async get() { return index; }}, () => null
        );
        assert.equal(enumLoc[0].uri.fsPath, pkgUri.fsPath);
        assert.equal(enumLoc[0].range.line, 1);

        // 3. bus_pkg::calc_next -> package function
        const fnLoc = await features.provideWorkspaceDefinition(
            doc, positionAt(consumerText, consumerText.indexOf('calc_next') + 2), {async get() { return index; }}, () => null
        );
        assert.equal(fnLoc[0].uri.fsPath, pkgUri.fsPath);
        assert.equal(fnLoc[0].range.line, 2);
    } finally {
        vscodeMock.workspace.findFiles = origFindFiles;
        vscodeMock.workspace.fs = origFs;
    }
});

test('WorkspaceModuleIndex 增量 updateFile/removeFile 只重读变更文件且支持 allowStale 后台重建', async () => {
    const uriA = vscodeMock.Uri.file('C:/rtl/mod_a.sv');
    const uriB = vscodeMock.Uri.file('C:/rtl/mod_b.sv');
    const uriC = vscodeMock.Uri.file('C:/rtl/mod_c.sv');

    const diskFiles = new Map([
        [uriA.fsPath, 'module mod_a(input logic i_clk); endmodule\n'],
        [uriB.fsPath, 'module mod_b(input logic i_clk, output logic o_old); endmodule\n'],
        [uriC.fsPath, 'module mod_c(input logic i_rst_n); endmodule\n']
    ]);
    const readCounts = new Map();
    let findCalls = 0;

    const origFindFiles = vscodeMock.workspace.findFiles;
    const origFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.findFiles = async include => {
        if (String(include).includes('xci')) return [];
        findCalls++;
        return [...diskFiles.keys()].map(p => vscodeMock.Uri.file(p));
    };
    vscodeMock.workspace.fs = {
        async stat(uri) {
            const content = diskFiles.get(uri.fsPath);
            if (content === undefined) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
            return {size: Buffer.byteLength(content)};
        },
        async readFile(uri) {
            readCounts.set(uri.fsPath, (readCounts.get(uri.fsPath) || 0) + 1);
            const content = diskFiles.get(uri.fsPath);
            if (content === undefined) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
            return Buffer.from(content, 'utf8');
        }
    };

    try {
        const indexer = new features.WorkspaceModuleIndex();
        const initial = await indexer.get();
        assert.equal(findCalls, 1);
        assert.deepEqual(initial.byName.get('mod_b')[0].ports.map(p => p.name), ['i_clk', 'o_old']);

        readCounts.clear();
        diskFiles.set(uriB.fsPath, 'module mod_b(input logic i_clk, output logic o_new, inout wire io_pin); endmodule\n');
        await indexer.updateFile(uriB);

        assert.equal(findCalls, 1, 'incremental update must not re-run workspace findFiles');
        assert.equal(readCounts.get(uriA.fsPath) || 0, 0, 'untouched mod_a.sv must not be re-read');
        assert.equal(readCounts.get(uriC.fsPath) || 0, 0, 'untouched mod_c.sv must not be re-read');
        assert.equal(readCounts.get(uriB.fsPath), 1, 'modified mod_b.sv must be read exactly once');

        const updated = await indexer.get();
        assert.deepEqual(
            updated.byName.get('mod_b')[0].ports.map(p => [p.name, p.direction]),
            [['i_clk', 'input'], ['o_new', 'output'], ['io_pin', 'inout']]
        );

        // Incremental removeFile deletes only c.sv without reading any files
        readCounts.clear();
        diskFiles.delete(uriC.fsPath);
        await indexer.removeFile(uriC);
        assert.equal(updated.byName.has('mod_c'), false);
        assert.equal(readCounts.size, 0);

        // Stale-while-revalidate: invalidate triggers slow background rebuild, allowStale returns lastCache immediately
        let releaseSlowBuild;
        const slowGate = new Promise(resolve => { releaseSlowBuild = resolve; });
        const prevFind = vscodeMock.workspace.findFiles;
        vscodeMock.workspace.findFiles = async include => {
            if (String(include).includes('xci')) return [];
            await slowGate;
            return [uriA, uriB];
        };
        indexer.invalidate();
        const staleIndex = await Promise.race([
            indexer.get({allowStale: true}),
            new Promise((_, reject) => setTimeout(() => reject(new Error('allowStale blocked on rebuild')), 100))
        ]);
        assert.ok(staleIndex.byName.has('mod_b'), 'allowStale must return previous cached index immediately');
        diskFiles.set(uriB.fsPath, 'module mod_b(input logic i_clk, output logic o_v3); endmodule\n');
        releaseSlowBuild();
        const freshIndex = await indexer.get();
        assert.deepEqual(freshIndex.byName.get('mod_b')[0].ports.map(p => p.name), ['i_clk', 'o_v3']);
        vscodeMock.workspace.findFiles = prevFind;
    } finally {
        vscodeMock.workspace.findFiles = origFindFiles;
        vscodeMock.workspace.fs = origFs;
    }
});

test('WorkspaceModuleIndex 跨构建缓存 findVivadoPrimitiveSource 查找结果', async () => {
    const fsModule = require('node:fs');
    const origExists = fsModule.existsSync;
    const existsCalls = [];
    fsModule.existsSync = target => {
        existsCalls.push(String(target));
        return false;
    };

    const topUri = vscodeMock.Uri.file('C:/rtl/top_prim.sv');
    const origFindFiles = vscodeMock.workspace.findFiles;
    const origFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.findFiles = async include => include.includes('xci') ? [] : [topUri];
    vscodeMock.workspace.fs = {
        async stat() { return {size: 64}; },
        async readFile() { return Buffer.from('module top_prim; UNKNOWN_PRIM u0(); endmodule\n', 'utf8'); }
    };

    try {
        const indexer = new features.WorkspaceModuleIndex(() => 'C:/Xilinx/Vivado/2023.2/bin/xvlog.bat');
        await indexer.get();
        const firstCount = existsCalls.length;
        assert.ok(firstCount > 0);
        indexer.invalidate();
        await indexer.get();
        assert.equal(existsCalls.length, firstCount, 'second build must reuse cached primitive lookup');
    } finally {
        fsModule.existsSync = origExists;
        vscodeMock.workspace.findFiles = origFindFiles;
        vscodeMock.workspace.fs = origFs;
    }
});

test('WorkspaceModuleIndex.updateFile 位于 work/ 父目录下的工程仍正常增量索引，仅排除工程内 work/ 子目录', async () => {
    const pathMod = require('node:path');
    const wsRoot = pathMod.resolve(process.platform === 'win32' ? 'D:/work/my_fpga_proj' : '/home/runner/work/my_fpga_proj');
    const rtlUri = vscodeMock.Uri.file(pathMod.join(wsRoot, 'rtl', 'mod_work_ok.sv'));
    const innerWorkUri = vscodeMock.Uri.file(pathMod.join(wsRoot, 'work', 'sim_tmp.sv'));

    const diskFiles = new Map([
        [rtlUri.fsPath, 'module mod_work_ok(input logic i_clk, output logic o_v1); endmodule\n'],
        [innerWorkUri.fsPath, 'module sim_tmp(input logic i_clk); endmodule\n']
    ]);
    const origFolders = vscodeMock.workspace.workspaceFolders;
    const origFindFiles = vscodeMock.workspace.findFiles;
    const origFs = vscodeMock.workspace.fs;
    vscodeMock.workspace.workspaceFolders = [{uri: vscodeMock.Uri.file(wsRoot)}];
    vscodeMock.workspace.findFiles = async include => include.includes('xci') ? [] : [rtlUri];
    vscodeMock.workspace.fs = {
        async stat(uri) {
            const content = diskFiles.get(uri.fsPath);
            if (content === undefined) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
            return {size: Buffer.byteLength(content)};
        },
        async readFile(uri) {
            const content = diskFiles.get(uri.fsPath);
            if (content === undefined) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
            return Buffer.from(content, 'utf8');
        }
    };

    try {
        const indexer = new features.WorkspaceModuleIndex();
        await indexer.get();
        diskFiles.set(rtlUri.fsPath, 'module mod_work_ok(input logic i_clk, output logic o_v2); endmodule\n');
        await indexer.updateFile(rtlUri);
        await indexer.updateFile(innerWorkUri);

        const idx = await indexer.get();
        assert.deepEqual(idx.byName.get('mod_work_ok')[0].ports.map(p => p.name), ['i_clk', 'o_v2']);
        assert.equal(idx.byName.has('sim_tmp'), false, 'workspace-internal work/ directory must still be excluded');
    } finally {
        vscodeMock.workspace.workspaceFolders = origFolders;
        vscodeMock.workspace.findFiles = origFindFiles;
        vscodeMock.workspace.fs = origFs;
    }
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Module = require('node:module');
const core = require('../../src/core/formatter');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');

const commands = new Map();
const warnings = [], errors = [];
const output = [], revealed = [];
const disposable = () => ({dispose() {}});
const vscode = {
    Range: class Range {
        constructor(line, character, endLine, endCharacter) {
            this.start = {line, character};
            this.end = {line: endLine, character: endCharacter};
        }
    },
    TextEdit: {replace: (range, newText) => ({range, newText})},
    commands: {registerCommand(id, callback) { commands.set(id, callback); return disposable(); }},
    languages: {
        createDiagnosticCollection: disposable,
        registerHoverProvider: disposable,
        registerCompletionItemProvider: disposable
    },
    workspace: {
        textDocuments: [],
        getConfiguration: () => ({get: (_key, fallback) => fallback}),
        onDidSaveTextDocument: disposable,
        onDidOpenTextDocument: disposable,
        onDidCloseTextDocument: disposable
    },
    window: {
        activeTextEditor: null,
        onDidChangeActiveTextEditor: disposable,
        showWarningMessage: message => warnings.push(message),
        showErrorMessage: message => errors.push(message),
        createOutputChannel: name => ({appendLine: message => output.push({name, message}),
            show: () => revealed.push(name), dispose() {}})
    }
};

// 只隔离编辑器 API 和非本测试功能注册；formatter/worker 使用真实实现与 Verible。
const load = Module._load;
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === './features/workspace-features') return {registerWorkspaceFeatures() {}};
    if (request === './features/wavedrom-webview') return {registerWaveDromFeatures() {}};
    return load.call(this, request, parent, isMain);
};
let extension;
try {
    extension = require('../../editors/vscode/extension');
} finally {
    Module._load = load;
}
extension.activate({subscriptions: []});

function editor(lines) {
    warnings.length = 0;
    errors.length = 0;
    output.length = 0;
    revealed.length = 0;
    const edits = [];
    const document = {languageId: 'systemverilog', version: 1, lineCount: lines.length,
        lineAt: line => ({text: lines[line]})};
    const instance = {document, selection: {isEmpty: false, start: {line: 1, character: 0}, end: {line: 2, character: 0}},
        async edit(callback) { callback({replace: (range, text) => edits.push({range, text})}); return true; }};
    vscode.window.activeTextEditor = instance;
    return {document, edits};
}

test('Ctrl+L 通过真实 worker/Core，只替换选中行的文本', async () => {
    const lines = ['module m;', 'wire a;// 中文', 'wire [31:0] longer_name;', 'endmodule'];
    const {edits} = editor(lines);
    await commands.get('verilog-instantiate.alignCode')();
    const result = core.formatLineRange(lines, 4, 1, 1);
    assert.deepEqual(edits.map(edit => ({line: edit.range.start.line, text: edit.text})), result.changes);
    assert.ok(edits.every(edit => edit.range.start.line === edit.range.end.line && !/[\r\n]/.test(edit.text)));
    assert.deepEqual(errors, []);
});

test('worker 排版期间文档版本变化时，编辑器拒绝应用旧结果', async () => {
    const {document, edits} = editor(['module m;', 'wire a;', 'endmodule']);
    const pending = commands.get('verilog-instantiate.alignCode')();
    document.version++;
    await pending;
    assert.deepEqual(edits, []);
    assert.match(warnings.join('\n'), /文件在排版期间已变化/);
});

test('未覆盖声明重复排版不弹提示或抢焦点，详细原因留在输出且Core报告保留', async () => {
    const lines = ['module m;', 'wire a, b;', 'wire [7:0] data;', 'endmodule'];
    editor(lines);
    const expected = core.formatLineRange(lines, 4, 1, 1);
    assert.ok(expected.skipped.length > 0);
    await commands.get('verilog-instantiate.alignCode')();
    await commands.get('verilog-instantiate.alignCode')();
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(revealed, []);
    for (const item of expected.skipped) assert.equal(output.filter(row => row.message === '  ' + item.reason).length, 2);
});

test('真实解析失败仍提示错误并保留输入', async () => {
    const {edits} = editor(['module broken( ;', 'endmodule']);
    await commands.get('verilog-instantiate.alignCode')();
    assert.deepEqual(edits, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /CST 排版未修改文件/);
    assert.deepEqual(warnings, []);
});

test('智能体 write 遇到未保存文档时拒绝写磁盘，check 保持只读', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-editor-dirty-'));
    t.after(() => {removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-editor-dirty-'}); vscode.workspace.textDocuments = [];});
    const file = path.join(dir, 'dirty.sv');
    const original = '\uFEFFmodule m;\r\nwire a;\r\nendmodule';
    fs.writeFileSync(file, original);
    vscode.workspace.textDocuments = [{isDirty: true, uri: {fsPath: file}}];
    const write = commands.get('otter-fpga-toolkit.formatFile')({file, mode: 'write'});
    assert.equal(write.exitCode, 2);
    assert.equal(write.wrote, false);
    assert.match(write.error, /dirty editor/);
    const check = commands.get('otter-fpga-toolkit.formatFile')({file});
    assert.equal(check.exitCode, 1);
    assert.equal(check.wrote, false);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(original));
});
